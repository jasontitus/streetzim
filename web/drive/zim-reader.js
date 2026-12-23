// StreetZim Drive — in-browser ZIM reader.
//
// Consumed by the service worker (importScripts) to turn a local .zim
// Blob into HTTP responses. Exposes StreetZimReader on the global scope,
// plus StreetZimHttpSource: a Blob look-alike over HTTP range requests
// that lets the same reader stream a ZIM off a web server (the online
// preview of the archive.org-hosted regions — docs/online-preview.md).
//
// Supported: ZIM v6 (new-namespace layout: content under 'C', which is
//            what `read()` defaults to) with uncompressed (flag 1/2) and
//            zstd (flag 5) clusters. Requires fzstd (loaded alongside via
//            importScripts or <script>) for zstd.
// Not yet:   ZIM v5 legacy namespaces ('A'/'-'), xz clusters (throws),
//            full-text search, title index, redirect chains > 1 hop.
//
// Format ref: https://wiki.openzim.org/wiki/ZIM_file_format
// If we hit weird ZIMs in the wild, cross-reference kiwix-js:
//   https://github.com/kiwix/kiwix-js/tree/main/app/js  (zimfile.js,
//   zimArchive.js, zimDirEntry.js). Its reader handles more edge cases
//   than we need here (split archives, titleList search, xz clusters).

(function(global) {
  'use strict';

  const MAGIC = 0x44D495A;
  const EXACT = { exact: true };   // HttpRangeSource.slice() option

  // How a compressed cluster is read. Its end is known only as an upper
  // bound: the next cluster or table after it (_clusterEnd). When that is
  // at most CLUSTER_WHOLE_READ away the whole span is read in ONE request,
  // as it always was: over HTTP (the online preview) a request costs a
  // round trip, and Europe has 7,048 clusters of 4-36 MiB. Only a farther
  // boundary is read in steps, CLUSTER_FIRST_READ first, then x4 up to the
  // frame's end: a merged ZIM's base (docs/language-matrix.md) keeps its
  // old tables after its last cluster, hundreds of MB on a continent.
  const CLUSTER_WHOLE_READ = 64 * 1024 * 1024;
  const CLUSTER_FIRST_READ = 4 * 1024 * 1024;

  // Where the zstd frame that starts at buf[pos] ends, from the frame
  // header and the 3-byte block headers alone (RFC 8878 §3.1.1): {end}
  // (an index into buf) once all of it is in buf, else {need}, a length
  // of buf that lets the walk get further. Skippable frames count as
  // frames. Throws on bytes that are not a frame.
  function zstdFrameExtent(buf, pos) {
    if (buf.length < pos + 8) return { need: pos + 8 };
    const magic = (buf[pos] | buf[pos + 1] << 8 | buf[pos + 2] << 16 | buf[pos + 3] << 24) >>> 0;
    if ((magic >>> 4) === 0x184D2A5) {     // skippable: magic, u32 size, data
      const n = (buf[pos + 4] | buf[pos + 5] << 8 | buf[pos + 6] << 16 | buf[pos + 7] << 24) >>> 0;
      const e = pos + 8 + n;
      return e <= buf.length ? { end: e } : { need: e };
    }
    if (magic !== 0xFD2FB528) throw new Error('invalid zstd data (no frame at ' + pos + ')');
    const fhd = buf[pos + 4];
    if (fhd & 0x08) throw new Error('invalid zstd data (reserved bit set)');
    const single = (fhd >> 5) & 1;
    const fcs = [single, 2, 4, 8][fhd >> 6];
    let p = pos + 5 + (single ? 0 : 1) + [0, 1, 2, 4][fhd & 3] + fcs;
    for (;;) {
      if (buf.length < p + 3) return { need: p + 3 };
      const bh = buf[p] | buf[p + 1] << 8 | buf[p + 2] << 16;
      const type = (bh >> 1) & 3;
      if (type === 3) throw new Error('invalid zstd data (reserved block type)');
      p += 3 + (type === 1 ? 1 : bh >>> 3);   // RLE blocks carry one byte
      if (bh & 1) break;                       // last block
    }
    if (fhd & 0x04) p += 4;                    // content checksum
    return p <= buf.length ? { end: p } : { need: p };
  }

  // The length a cluster's decoded data says it has: the last word of its
  // blob offset table. `parts`: the decoded frames so far, `have` bytes in
  // all. null while they do not hold the whole table (or hold no table).
  function clusterDataLength(parts, have, extended) {
    const w = extended ? 8 : 4;
    if (!parts.length || have < w) return null;
    let data = parts[0];
    const word = (d, o) => {
      const v = new DataView(d.buffer, d.byteOffset, d.byteLength);
      return extended ? v.getUint32(o, true) + v.getUint32(o + 4, true) * 0x100000000
                      : v.getUint32(o, true);
    };
    if (data.length < w) data = concatParts(parts, have);
    const first = word(data, 0);
    if (first < w || first % w || first > have) return null;
    if (first > data.length) data = concatParts(parts, have);
    return word(data, first - w);
  }

  function concatParts(parts, have) {
    if (parts.length === 1) return parts[0];
    const all = new Uint8Array(have);
    let o = 0;
    for (const p of parts) { all.set(p, o); o += p.length; }
    return all;
  }

  function u8 (v, o) { return v.getUint8(o); }
  function u16(v, o) { return v.getUint16(o, true); }
  function u32(v, o) { return v.getUint32(o, true); }
  function u64(v, o) {
    // Safe up to 2^53 ≈ 9 PB — plenty for any ZIM we'll see.
    return v.getUint32(o, true) + v.getUint32(o + 4, true) * 0x100000000;
  }

  function readCString(view, offset) {
    if (offset >= view.byteLength) {
      // String ran off the end of the buffer we over-read (a dirent
      // with a >8 KB URL/title). Return empty rather than constructing
      // a negative-length view, which throws RangeError.
      return { str: '', nextOffset: offset + 1 };
    }
    const u8a = new Uint8Array(view.buffer, view.byteOffset + offset,
                               view.byteLength - offset);
    let end = 0;
    while (end < u8a.length && u8a[end] !== 0) end++;
    const str = new TextDecoder('utf-8').decode(u8a.subarray(0, end));
    return { str: str, nextOffset: offset + end + 1 };
  }

  // Count-bounded, and optionally byte-bounded when `sizeOf` is given: an
  // entry larger than the whole budget is not kept at all (a one-shot
  // read), and older entries go until the total fits.
  class LRU {
    constructor(limit, maxBytes, sizeOf) {
      this.limit = limit;
      this.maxBytes = maxBytes || 0;
      this.sizeOf = sizeOf || null;
      this.bytes = 0;
      this.map = new Map();
    }
    get(k) {
      if (!this.map.has(k)) return undefined;
      const v = this.map.get(k);
      this.map.delete(k); this.map.set(k, v);
      return v;
    }
    _drop(k) {
      if (this.sizeOf) this.bytes -= this.sizeOf(this.map.get(k));
      this.map.delete(k);
    }
    set(k, v) {
      const size = this.sizeOf ? this.sizeOf(v) : 0;
      if (this.map.has(k)) this._drop(k);
      if (this.maxBytes && size > this.maxBytes) return;
      this.map.set(k, v);
      this.bytes += size;
      while (this.map.size > this.limit || (this.maxBytes && this.bytes > this.maxBytes)) {
        this._drop(this.map.keys().next().value);
      }
    }
  }

  class ZimReader {
    constructor(file) {
      if (!file || typeof file.slice !== 'function') {
        throw new Error('ZimReader: expected a File or Blob');
      }
      this.file = file;
      this.size = file.size;
      this.header = null;
      this.mimeList = null;
      // Byte budgets keep a phone's service worker alive. A cluster
      // usually decompresses to ~2 MiB, but a Wikidata bucket is a
      // 30–45 MB blob in a cluster of its own and a raw routing cluster
      // can be 100 MB+; an east-coast-us browse with one search held
      // 52 MB of clusters under the old count-only bound, and iOS or a
      // low-RAM Android kills a worker that grows past a few hundred MB.
      // Halved where the device reports ≤ 2 GB (Chrome exposes
      // deviceMemory to workers; WebKit does not and gets the full
      // budget). See docs/mobile-browser-review.md.
      const lowMem = (typeof navigator !== 'undefined' && navigator &&
                      navigator.deviceMemory && navigator.deviceMemory <= 2);
      const MB = 1048576;
      this.clusterCache = new LRU(8, (lowMem ? 32 : 64) * MB,   // clusterNum → {data, extended}
                                  (c) => c.data.byteLength);
      this.clusterLoads = new Map();        // clusterNum → Promise of the load in flight
      this.blobCache = new LRU(512, (lowMem ? 16 : 32) * MB,    // "c:b" → Uint8Array
                               (u) => u.byteLength);
      this.entryCache = new LRU(1024);      // "ns/url"   → {mime, cluster, blob}
      this.urlPtrPageCache = new LRU(256);  // page index → Uint8Array
      this.rawClusterMeta = new LRU(512);   // clusterNum → {start, extended, table} | false (~1–4 KB each)
      this.direntByIndex = new LRU(4096);   // entry index → parsed dirent (remote sources)
    }

    // `exact` (remote sources only): fetch just these bytes instead of the
    // surrounding cache blocks — for probes far from anything else we
    // will want.
    async _readRange(offset, length, exact) {
      if (offset < 0 || offset + length > this.size) {
        throw new Error(`ZimReader: out-of-range read (${offset}+${length} of ${this.size})`);
      }
      const part = (exact && this.file.remote)
        ? this.file.slice(offset, offset + length, EXACT)
        : this.file.slice(offset, offset + length);
      return new Uint8Array(await part.arrayBuffer());
    }

    async open() {
      const buf = await this._readRange(0, 80);
      const v = new DataView(buf.buffer);
      const magic = u32(v, 0);
      if (magic !== MAGIC) {
        throw new Error('Not a ZIM file (magic=0x' + magic.toString(16) + ')');
      }
      this.header = {
        majorVersion:   u16(v, 4),
        minorVersion:   u16(v, 6),
        articleCount:   u32(v, 24),
        clusterCount:   u32(v, 28),
        urlPtrPos:      u64(v, 32),
        titlePtrPos:    u64(v, 40),
        clusterPtrPos:  u64(v, 48),
        mimeListPos:    u64(v, 56),
        mainPage:       u32(v, 64),
        layoutPage:     u32(v, 68),
        checksumPos:    u64(v, 72)
      };
      await this._loadMimeList();
      return this.header;
    }

    async _loadMimeList() {
      const len = Math.max(0, this.header.urlPtrPos - this.header.mimeListPos);
      const buf = await this._readRange(this.header.mimeListPos, Math.min(len, 65536));
      const view = new DataView(buf.buffer);
      const list = [];
      let off = 0;
      while (off < buf.length) {
        const r = readCString(view, off);
        if (r.str === '') break;
        list.push(r.str);
        off = r.nextOffset;
      }
      this.mimeList = list;
    }

    async _readUrlPointer(idx) {
      const pageSize = 4096; // pointers; 32 KiB per page
      const page = Math.floor(idx / pageSize);
      const inPage = idx - page * pageSize;
      let buf = this.urlPtrPageCache.get(page);
      if (buf === undefined) {
        const first = page * pageSize;
        const count = Math.min(pageSize, this.header.articleCount - first);
        buf = await this._readRange(this.header.urlPtrPos + first * 8, count * 8);
        this.urlPtrPageCache.set(page, buf);
      }
      return u64(new DataView(buf.buffer, buf.byteOffset, buf.byteLength), inPage * 8);
    }

    // Smallest boundary strictly greater than `start`. Candidates are the
    // other cluster offsets AND the structures the writer puts after the
    // cluster data — the URL pointer list, title index, cluster pointer
    // list and MIME list. The array is built and sorted once —
    // clusterCount * 8 bytes, tens of KB for a regional ZIM — and reused
    // for every later cluster read.
    //
    // The LAST cluster by file offset has no cluster after it, and falling
    // back to `checksumPos` handed fzstd the cluster plus everything
    // between it and the checksum: 215 MB of index structures on
    // east-coast-us, which the one-shot decoder rejects with "invalid
    // zstd data". libzim never noticed because it decompresses streaming
    // and reads the cluster's own blob table, never needing an end.
    // Every ZIM has this over-read (korea-mongolia 236 MB, washington-dc
    // 675 KB); it only breaks a page when something it fetches lands in
    // that last cluster, as category-index/manifest.json did.
    async _clusterEnd(start) {
      const offs = await this._clusterBoundaries();
      let lo = 0, hi = offs.length;
      while (lo < hi) {                      // first boundary > start
        const mid = (lo + hi) >> 1;
        if (offs[mid] > start) hi = mid; else lo = mid + 1;
      }
      return lo < offs.length ? offs[lo] : this.header.checksumPos;
    }

    // The sorted table is kept as a promise: the first screenful of tiles
    // asks for it all at once, and each one used to read and sort the
    // whole pointer list (82,000 clusters on the largest maps) for itself.
    // A failed read is forgotten, so the next caller tries again.
    _clusterBoundaries() {
      if (!this._sortedClusterOffsets) {
        const p = this._readClusterBoundaries();
        this._sortedClusterOffsets = p;
        p.catch(() => { if (this._sortedClusterOffsets === p) this._sortedClusterOffsets = null; });
      }
      return this._sortedClusterOffsets;
    }

    async _readClusterBoundaries() {
      const n = this.header.clusterCount;
      const buf = await this._readRange(this.header.clusterPtrPos, n * 8);
      const v = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
      const offs = new Array(n);
      for (let i = 0; i < n; i++) offs[i] = u64(v, i * 8);
      for (const after of [this.header.urlPtrPos, this.header.titlePtrPos,
                           this.header.clusterPtrPos, this.header.mimeListPos]) {
        if (after) offs.push(after);
      }
      offs.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      return offs;
    }

    async _readClusterPointer(idx) {
      const buf = await this._readRange(this.header.clusterPtrPos + idx * 8, 8);
      return u64(new DataView(buf.buffer), 0);
    }

    async _readDirEntryAt(offset, exact) {
      // Over-read — DirEntries are typically < 512 B including URL + title.
      // If a string ran past our buffer we re-fetch larger.
      const initial = Math.min(1024, this.size - offset);
      let buf = await this._readRange(offset, initial, exact);
      let v = new DataView(buf.buffer);
      const mimeType = u16(v, 0);
      const isRedirect = mimeType === 0xFFFF;
      const isSpecial  = mimeType >= 0xFFFD;
      const namespace = String.fromCharCode(u8(v, 3));
      let headEnd = 8;
      const extra = {};
      if (isRedirect) {
        extra.redirectIndex = u32(v, 8);
        headEnd = 12;
      } else if (!isSpecial) {
        extra.clusterNumber = u32(v, 8);
        extra.blobNumber    = u32(v, 12);
        headEnd = 16;
      }
      let r = readCString(v, headEnd);
      let url = r.str;
      let nextOff = r.nextOffset;
      if (nextOff >= buf.length && buf.length < this.size - offset) {
        buf = await this._readRange(offset, Math.min(8192, this.size - offset), exact);
        v = new DataView(buf.buffer);
        r = readCString(v, headEnd);
        url = r.str; nextOff = r.nextOffset;
      }
      const tr = readCString(v, nextOff);
      return Object.assign({
        mimeType, namespace, url, title: tr.str,
        isRedirect, isSpecial
      }, extra);
    }

    // Search the URL pointer list for an entry whose (ns, url) matches.
    // ZIM sorts by (ns, url) ascending.
    async findEntry(path, namespace) {
      namespace = namespace || 'C';
      const cacheKey = namespace + '/' + path;
      const cached = this.entryCache.get(cacheKey);
      if (cached !== undefined) return cached;

      let lo = 0, hi = this.header.articleCount - 1;
      // A binary search is strictly sequential — one dependent read per
      // level, ~25 levels on a 39 M-entry continent ZIM — and on a remote
      // source every level is a network round trip. There, probe FANOUT
      // evenly spaced entries per round in parallel: log(FANOUT+1) rounds.
      // Measured on Europe (62 GiB) in Chrome against archive.org, where
      // the viewer starts ~20 lookups at once: fanout 1 and 3 reach the
      // map in the same time (15 s here), 3 moves half the bytes (7 vs
      // 15 MB) and shortens an isolated lookup's chain by a third; 6 and
      // 16 only add requests (21 s, 33 s). Local Blobs keep the plain
      // binary search: reads are cheap and it touches fewer bytes.
      const fanout = this.file.remote ? (this.file.fanout || 3) : 1;
      while (lo <= hi) {
        if (fanout > 1 && hi - lo >= 2 * fanout) {
          const step = (hi - lo + 1) / (fanout + 1);
          const idxs = [];
          for (let i = 1; i <= fanout; i++) idxs.push(lo + Math.floor(step * i));
          const des = await Promise.all(idxs.map((i) => this._direntAtIndex(i, sparseFor(step))));
          let found = null;
          for (let j = 0; j < idxs.length; j++) {
            const cmp = cmpNsUrl(des[j].namespace, des[j].url, namespace, path);
            if (cmp === 0) { found = des[j]; break; }
            if (cmp < 0) lo = idxs[j] + 1;       // probe sorts before the target
            else { hi = idxs[j] - 1; break; }    // first probe after it bounds hi
          }
          if (found) return this._resolveEntry(cacheKey, found);
          continue;
        }
        const mid = (lo + hi) >>> 1;
        const de = await this._direntAtIndex(mid, sparseFor((hi - lo) / 2));
        const cmp = cmpNsUrl(de.namespace, de.url, namespace, path);
        if (cmp === 0) return this._resolveEntry(cacheKey, de);
        if (cmp < 0) lo = mid + 1;
        else         hi = mid - 1;
      }
      this.entryCache.set(cacheKey, null);
      return null;
    }

    // The dirent at URL-pointer index `idx`. Remote sources memoise the
    // parsed result by index: the top rounds of every lookup probe the
    // same indices, so after the first lookup they cost nothing.
    async _direntAtIndex(idx, sparse) {
      const hit = this.direntByIndex.get(idx);
      if (hit) return hit;
      let off;
      if (sparse && sparse.ptr) {
        const b = await this._readRange(this.header.urlPtrPos + idx * 8, 8, true);
        off = u64(new DataView(b.buffer, b.byteOffset, b.byteLength), 0);
      } else {
        off = await this._readUrlPointer(idx);
      }
      const de = await this._readDirEntryAt(off, !!(sparse && sparse.dirent));
      if (this.file.remote) this.direntByIndex.set(idx, de);
      return de;
    }

    // Follow one redirect hop and memoise the (mime, cluster, blob) triple.
    async _resolveEntry(cacheKey, de) {
      let resolved = de;
      if (de.isRedirect) {
        const targetOff = await this._readUrlPointer(de.redirectIndex);
        resolved = await this._readDirEntryAt(targetOff);
        if (resolved.isRedirect || resolved.isSpecial) {
          this.entryCache.set(cacheKey, null);
          return null;
        }
      }
      if (resolved.isSpecial) {
        this.entryCache.set(cacheKey, null);
        return null;
      }
      const info = {
        mime: this.mimeList[resolved.mimeType] || 'application/octet-stream',
        cluster: resolved.clusterNumber,
        blob: resolved.blobNumber,
        namespace: resolved.namespace,
        url: resolved.url
      };
      this.entryCache.set(cacheKey, info);
      return info;
    }

    // A decoded cluster, from the cache or from the one load of it that is
    // running. MapLibre asks for a dozen tiles at once and neighbours share
    // a cluster, so without the sharing each of them read and decoded the
    // same cluster again. Only a load in flight is shared: it leaves the
    // map when it settles, so a failure is never handed to a later caller.
    _loadCluster(clusterNum) {
      const cached = this.clusterCache.get(clusterNum);
      if (cached) return Promise.resolve(cached);
      const running = this.clusterLoads.get(clusterNum);
      if (running) return running;
      const p = this._decodeCluster(clusterNum)
        .finally(() => { this.clusterLoads.delete(clusterNum); });
      this.clusterLoads.set(clusterNum, p);
      return p;
    }

    async _decodeCluster(clusterNum) {
      const start = await this._readClusterPointer(clusterNum);
      // A cluster's length is "up to wherever the next cluster STARTS IN
      // THE FILE" — which is not necessarily clusterPtr[n+1]. The ZIM
      // format does not require clusters to be laid out in pointer order,
      // and a writer that emits them concurrently does not: a zimru build
      // of California had 2182 of 5182 transitions going backwards, so
      // `clusterPtr[n+1] - clusterPtr[n]` came out as -2215017 and fzstd
      // was handed garbage ("invalid zstd data"). libzim never noticed
      // because it decompresses streaming from the start and reads the
      // cluster's own blob-offset table, never needing an end offset.
      // Take the next-highest offset instead of the next index.
      //
      // That offset is only an upper bound: a merged ZIM keeps the base's
      // bytes where they were, so the base's last cluster is followed by
      // the base's old tables and only then by the next cluster. A zstd
      // cluster is decoded to the end of its frame (_readZstdCluster),
      // never to the boundary.
      const end = await this._clusterEnd(start);
      const span = end - start;
      const first = await this._readRange(start, span <= CLUSTER_WHOLE_READ ? span : CLUSTER_FIRST_READ);
      const info = first[0];
      const compression = info & 0x0F;
      const extended = (info & 0x10) !== 0;
      let payload;
      if (compression === 1 || compression === 2) {
        // Raw clusters are never loaded whole: _readBlob reads their blobs
        // alone (_readRawBlob).
        throw new Error('raw cluster ' + clusterNum + ' is read blob by blob');
      } else if (compression === 5) {
        if (!global.fzstd || typeof global.fzstd.decompress !== 'function') {
          throw new Error('zstd decoder (fzstd) not loaded');
        }
        payload = await this._readZstdCluster(start, end, first, extended);
      } else if (compression === 4) {
        throw new Error('xz-compressed ZIMs are not supported');
      } else {
        throw new Error('Unknown cluster compression: ' + compression);
      }
      const cluster = { data: payload, extended };
      this.clusterCache.set(clusterNum, cluster);
      return cluster;
    }

    // The decoded payload of the zstd cluster at `start`. Its frames are
    // found from their frame and block headers (zstdFrameExtent, nothing
    // decoded), and exactly those bytes go to fzstd. fzstd cannot stop by
    // itself: its one-shot decompress() and the push() of its streaming
    // Decompress both take every byte after a frame as the next frame, so
    // the old tables after a merged base's last cluster made them throw
    // "invalid zstd data". `first`: the bytes read from `start` (the whole
    // span when the boundary is near, see CLUSTER_WHOLE_READ); a frame that
    // runs past them is read on, x4 at a time, never past `end`. Frames
    // follow one another, skippable ones included, until the cluster's
    // own blob table is covered or its bytes end.
    async _readZstdCluster(start, end, first, extended) {
      const span = end - start;
      let buf = first;
      let pos = 1;                          // after the info byte
      const parts = [];
      let have = 0;
      for (;;) {
        let ext = zstdFrameExtent(buf, pos);
        while (ext.end === undefined) {
          if (buf.length >= span) {
            throw new Error('zstd frame at ' + (start + pos) + ' runs past the cluster end ' + end);
          }
          const want = Math.min(span, Math.max(ext.need, buf.length * 4));
          const more = await this._readRange(start + buf.length, want - buf.length);
          const grown = new Uint8Array(want);
          grown.set(buf);
          grown.set(more, buf.length);
          buf = grown;
          ext = zstdFrameExtent(buf, pos);
        }
        const out = global.fzstd.decompress(buf.subarray(pos, ext.end));
        if (out.length) { parts.push(out); have += out.length; }
        pos = ext.end;
        if (pos >= span) break;
        const need = clusterDataLength(parts, have, extended);
        if (need !== null && have >= need) break;
      }
      return concatParts(parts, have);
    }

    async _readBlob(clusterNum, blobNum) {
      const key = clusterNum + ':' + blobNum;
      const cached = this.blobCache.get(key);
      if (cached) return cached;

      // Raw cluster: read the blob's own bytes instead of the whole
      // cluster (null → compressed, take the normal path). Over the
      // network that is the difference between a tile and 2 MiB; on a
      // local file it keeps a small entry that shares its cluster with a
      // 100 MB routing chunk from pulling the chunk into memory — libzim
      // closes an uncompressed cluster only after the item that pushed
      // it past the target size, so big raw items do get such neighbours.
      let out = !this.clusterCache.get(clusterNum)
        ? await this._readRawBlob(clusterNum, blobNum)
        : null;
      if (!out) {
        const cluster = await this._loadCluster(clusterNum);
        const { data, extended } = cluster;
        const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
        const wordSize = extended ? 8 : 4;
        const readOff = extended
          ? (o) => v.getUint32(o, true) + v.getUint32(o + 4, true) * 0x100000000
          : (o) => v.getUint32(o, true);
        const firstOffset = readOff(0);
        const numBlobs = (firstOffset / wordSize) - 1;
        if (blobNum < 0 || blobNum >= numBlobs) {
          throw new Error('blobNumber ' + blobNum + ' out of range (' + numBlobs + ')');
        }
        const start = readOff(blobNum * wordSize);
        const stop  = readOff((blobNum + 1) * wordSize);
        // Copy, don't subarray: a subarray pins the whole decompressed
        // cluster buffer for as long as the blob sits in blobCache, so
        // 512 cached tiles could keep 512 evicted clusters (2 MB each,
        // far more for search/routing clusters) alive inside the SW.
        out = data.slice(start, stop);
      }
      // Only memoise small blobs; big search/routing payloads are
      // one-shot reads and would blow the count-based LRU's budget.
      if (out.byteLength <= 512 * 1024) this.blobCache.set(key, out);
      return out;
    }

    // Raw (uncompressed) cluster metadata: where it starts and its blob
    // offset table, read once per cluster (9 bytes, then the table).
    // `false` for compressed clusters, whose zstd frame has to be decoded
    // from the start anyway.
    async _rawClusterMeta(clusterNum) {
      let meta = this.rawClusterMeta.get(clusterNum);
      if (meta !== undefined) return meta;
      const start = await this._readClusterPointer(clusterNum);
      const head = await this._readRange(start, Math.min(9, this.size - start));
      const compression = head[0] & 0x0F;
      if (compression !== 1 && compression !== 2) {
        meta = false;
      } else {
        const extended = (head[0] & 0x10) !== 0;
        const hv = new DataView(head.buffer, head.byteOffset, head.byteLength);
        const firstOffset = extended
          ? hv.getUint32(1, true) + hv.getUint32(5, true) * 0x100000000
          : hv.getUint32(1, true);
        // The offset table is the first `firstOffset` bytes of the
        // cluster payload: (numBlobs + 1) little-endian words.
        const table = await this._readRange(start + 1, firstOffset);
        meta = { start, extended, table };
      }
      this.rawClusterMeta.set(clusterNum, meta);
      return meta;
    }

    // Byte span of blob `blobNum` in the FILE, when its cluster is raw:
    // {offset, length}. null for compressed clusters. This is what lets a
    // caller hand out a raw blob without reading it into memory at all —
    // a Blob.slice() or a ranged fetch of exactly these bytes.
    async rawBlobSpan(clusterNum, blobNum) {
      const meta = await this._rawClusterMeta(clusterNum);
      if (!meta) return null;
      const { start, extended, table } = meta;
      const wordSize = extended ? 8 : 4;
      const tv = new DataView(table.buffer, table.byteOffset, table.byteLength);
      const readOff = extended
        ? (o) => tv.getUint32(o, true) + tv.getUint32(o + 4, true) * 0x100000000
        : (o) => tv.getUint32(o, true);
      const numBlobs = (table.byteLength / wordSize) - 1;
      if (blobNum < 0 || blobNum >= numBlobs) {
        throw new Error('blobNumber ' + blobNum + ' out of range (' + numBlobs + ')');
      }
      const bStart = readOff(blobNum * wordSize);
      const bStop  = readOff((blobNum + 1) * wordSize);
      return { offset: start + 1 + bStart, length: bStop - bStart };
    }

    // One blob of a raw cluster, read on its own — null for compressed
    // clusters, whose zstd frame has to be decoded from the start anyway.
    async _readRawBlob(clusterNum, blobNum) {
      const span = await this.rawBlobSpan(clusterNum, blobNum);
      if (!span) return null;
      return this._readRange(span.offset, span.length);
    }

    // The bytes of an entry findEntry() returned.
    async readEntry(entry) {
      const data = await this._readBlob(entry.cluster, entry.blob);
      return { mime: entry.mime, data: data, url: entry.url };
    }

    // Main entry point — look up a content path. Returns null if not found.
    async read(path, namespace) {
      // Normalize: strip leading slash / "./". Percent-decoding is the
      // caller's job (sw.js decodes exactly once) — decoding here as
      // well made any entry whose real path contains a literal %XX
      // (e.g. a Wikipedia title with "%20" in it) unreachable.
      path = String(path || '').replace(/^\.?\//, '');
      const entry = await this.findEntry(path, namespace);
      if (!entry) return null;
      return this.readEntry(entry);
    }

    // Normalise a content path the way read() does.
    static normalizePath(path) {
      return String(path || '').replace(/^\.?\//, '');
    }

    // What the caches hold right now. The SW's status message surfaces
    // it so a phone's memory can be reasoned about with numbers rather
    // than guesses (docs/mobile-browser-review.md).
    get cacheStats() {
      const tally = (lru, size) => {
        let n = 0, bytes = 0;
        for (const v of lru.map.values()) { n++; bytes += size(v); }
        return { n, bytes };
      };
      const clusters = tally(this.clusterCache, (c) => c.data.byteLength);
      const blobs = tally(this.blobCache, (u) => u.byteLength);
      const blocks = (this.file && this.file.blocks)
        ? tally(this.file.blocks, (u) => u.byteLength) : { n: 0, bytes: 0 };
      return { clusters, blobs, blocks, totalBytes: clusters.bytes + blobs.bytes + blocks.bytes };
    }

    get info() {
      if (!this.header) return null;
      return {
        version: this.header.majorVersion + '.' + this.header.minorVersion,
        articles: this.header.articleCount,
        clusters: this.header.clusterCount,
        sizeMB: (this.size / (1024 * 1024)).toFixed(1)
      };
    }
  }

  // ZIM sorts dirents by their UTF-8 bytes, which is code-point order.
  // JS `<` on strings compares UTF-16 code units, which disagrees for
  // any character above U+FFFF (CJK Extension B, emoji) versus one in
  // U+E000–U+FFFF — enough to misdirect the binary search.
  function cmpCodePoints(a, b) {
    const la = a.length, lb = b.length;
    let i = 0, j = 0;
    while (i < la && j < lb) {
      const ca = a.codePointAt(i);
      const cb = b.codePointAt(j);
      if (ca !== cb) return ca < cb ? -1 : 1;
      i += ca > 0xFFFF ? 2 : 1;
      j += cb > 0xFFFF ? 2 : 1;
    }
    if (i < la) return 1;
    if (j < lb) return -1;
    return 0;
  }

  // Which reads of a lookup probe `step` entries from its neighbours
  // should skip the block cache: further apart than a cache block, a
  // probe reads just its own bytes (nothing near it will be wanted);
  // once probes crowd together, block reads pay off because the final
  // steps and neighbouring lookups land on the same blocks. 8 B per
  // pointer; dirents average well under 128 B.
  function sparseFor(step) {
    return { ptr: step > 16384, dirent: step > 1024 };
  }

  function cmpNsUrl(aNs, aUrl, bNs, bUrl) {
    if (aNs !== bNs) return aNs < bNs ? -1 : 1;
    if (aUrl === bUrl) return 0;
    return cmpCodePoints(aUrl, bUrl);
  }

  // ---------- HTTP range source ----------
  //
  // Duck-types the two Blob members ZimReader uses — `size` and
  // `slice(start, end).arrayBuffer()` — on top of HTTP byte-range
  // requests, so the reader above streams a ZIM straight off a web
  // server without knowing the difference. This is what the online
  // preview of the archive.org-hosted regions runs on: the picker hands
  // the service worker a URL instead of a File (docs/online-preview.md).
  //
  // Small reads are served from fixed, aligned blocks kept in an LRU:
  // the dirent binary search revisits the same few blocks for every
  // lookup, and an aligned range is byte-identical from one request to
  // the next, so the browser HTTP cache can answer repeats after the
  // service worker (and this cache with it) has been torn down. Reads of
  // a block or more — whole clusters, routing chunks — fetch their exact
  // range and are not cached here.
  //
  // The server must answer `Range: bytes=a-b` with a 206 (a 200 means it
  // is about to stream the whole file, which is refused before the body
  // is read) and, cross-origin, send CORS headers exposing Content-Range.
  //
  // Every wait is bounded: a phone that changes networks, or a proxy whose
  // upstream hangs, leaves a connection that neither answers nor fails.
  // Reads in flight are shared, so one such connection used to hold every
  // later read of the same block for as long as the browser kept the
  // socket. What is timed is the SOURCE's silence, not one request's: a
  // dozen reads share one link, the browser queues all but six of them
  // (HTTP/1.1) or the server sends them largely one after another
  // (HTTP/2), and on a slow phone the last waits minutes for its turn
  // while the others download. So a wait ends after STALL_MS in which
  // nothing at all arrived. A connection that died among live ones is
  // given up after DEAD_MS without a byte of its own; twice that stays
  // within the 5 minutes browsers let a worker's event run. No caller can
  // cancel a read: the only abort is this clock on the shared request
  // itself, and it ends in an ordinary retryable failure.
  const STALL_MS = 30000;
  const DEAD_MS = 140000;
  // A body handed on unread (openRange) arrives out of the source's sight.
  // It counts as traffic for as long as it takes at 100 KB/s, but not for
  // more than two STALL_MS: it may be over sooner, and the network dead.
  const SLOW_LINK = 100;                // bytes per ms
  const now = () => (typeof performance === 'object' ? performance : Date).now();
  class HttpRangeSource {
    constructor(url, opts) {
      opts = opts || {};
      if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) {
        throw new Error('HttpRangeSource: expected an http(s) URL');
      }
      this.url = url;
      this.remote = true;                 // ZimReader reads raw clusters piecemeal
      this.size = 0;                      // known after open()
      this.blockSize = opts.blockSize || 128 * 1024;
      this.fanout = opts.fanout || 0;     // lookup probes per round (0 = reader default)
      this.blocks = new LRU(opts.maxBlocks || 256);   // block index → Uint8Array
      this.inflight = new Map();          // block index → Promise<Uint8Array>
      this.stats = { requests: 0, bytes: 0 };
      this.stallMs = opts.stallMs || STALL_MS;   // longest silence of the whole source
      this.deadMs = opts.deadMs || DEAD_MS;      // longest silence of one request while others arrive
      this.aliveAt = -Infinity;                  // when anything last arrived, from any request
      this.etag = null;
      this.lastModified = null;
      this.sourceChanged = null;
    }

    // Fetch block 0 (the header and, for every ZIM we ship, the whole
    // MIME list live there) and learn the file size from Content-Range.
    async open() {
      const res = await this._fetch(0, this.blockSize - 1);
      const cr = parseContentRange(res.headers.get('Content-Range'));
      this.etag = res.headers.get('ETag');
      this.lastModified = res.headers.get('Last-Modified');
      const buf = new Uint8Array(await readBody(res, this.blockSize, this));
      this.size = (cr && cr.total > 0) ? cr.total : await this._sizeFromHead();
      if (!(this.size > 0)) {
        throw new Error('HttpRangeSource: could not determine the file size ' +
          '(no Content-Range or Content-Length exposed by ' + this.url + ')');
      }
      if (buf.byteLength !== Math.min(this.blockSize, this.size)) {
        throw new Error('HttpRangeSource: short read opening ' + this.url +
          ' (' + buf.byteLength + ' of ' + Math.min(this.blockSize, this.size) + ')');
      }
      this.blocks.set(0, buf);
      return this;
    }

    // A verified 206 for exactly these bytes (inclusive), body unread —
    // for handing a big blob's stream straight on to a Response. Only the
    // wait for the headers is bounded; the body is the page's to read.
    openRange(start, end) {
      if (start < 0 || end >= this.size || end < start) {
        return Promise.reject(new Error('HttpRangeSource: out-of-range ' + start + '-' + end + ' of ' + this.size));
      }
      return this._fetch(start, end).then((res) => {
        // It takes its share of the link from here on, out of sight.
        this.aliveAt = Math.max(this.aliveAt, now() + Math.min(2 * this.stallMs, (end - start + 1) / SLOW_LINK));
        return res;
      });
    }

    // Blob.prototype.slice look-alike; only .arrayBuffer() is provided.
    // `opts.exact` fetches just those bytes, bypassing the block cache.
    slice(start, end, opts) {
      const self = this;
      const exact = !!(opts && opts.exact);
      return { arrayBuffer: function() { return self._read(start, end - start, exact); } };
    }

    async _read(offset, length, exact) {
      if (this.sourceChanged) throw this.sourceChanged;
      if (length <= 0) return new ArrayBuffer(0);
      if (offset < 0 || offset + length > this.size) {
        throw new Error('HttpRangeSource: out-of-range read (' + offset + '+' +
          length + ' of ' + this.size + ')');
      }
      const bs = this.blockSize;
      if (exact || length >= bs) return this._exact(offset, length);
      const first = Math.floor(offset / bs);
      const last = Math.floor((offset + length - 1) / bs);
      const pending = [];
      for (let i = first; i <= last; i++) pending.push(this._block(i));
      const blocks = await Promise.all(pending);
      if (first === last) {
        const o = offset - first * bs;
        return blocks[0].slice(o, o + length).buffer;
      }
      const out = new Uint8Array(length);
      let pos = 0;
      for (let i = first; i <= last; i++) {
        const b = blocks[i - first];
        const from = (i === first) ? offset - first * bs : 0;
        const to = (i === last) ? (offset + length) - last * bs : b.byteLength;
        out.set(b.subarray(from, to), pos);
        pos += to - from;
      }
      return out.buffer;
    }

    // One uncached range, shared with any identical read in flight.
    _exact(offset, length) {
      const key = offset + ':' + length;
      const running = this.inflight.get(key);
      if (running) return running;
      const p = this._fetch(offset, offset + length - 1)
        .then((res) => readBody(res, length, this))
        .then((buf) => {
          if (buf.byteLength !== length) {
            throw new Error('HttpRangeSource: short read (' + buf.byteLength +
              ' of ' + length + ')');
          }
          return buf;
        })
        .finally(() => { if (this.inflight.get(key) === p) this.inflight.delete(key); });
      this.inflight.set(key, p);
      return p;
    }

    _block(i) {
      const hit = this.blocks.get(i);
      if (hit) return Promise.resolve(hit);
      const running = this.inflight.get(i);
      if (running) return running;
      const start = i * this.blockSize;
      const end = Math.min(start + this.blockSize, this.size) - 1;
      const p = this._fetch(start, end)
        .then((res) => readBody(res, end - start + 1, this))
        .then((buf) => {
          const u8 = new Uint8Array(buf);
          if (u8.byteLength !== end - start + 1) {
            throw new Error('HttpRangeSource: short block ' + i + ' (' +
              u8.byteLength + ' of ' + (end - start + 1) + ')');
          }
          this.blocks.set(i, u8);
          return u8;
        })
        .finally(() => { if (this.inflight.get(i) === p) this.inflight.delete(i); });
      this.inflight.set(i, p);
      return p;
    }

    // `p`, the headers of a request or its next chunk, unless it is overdue
    // (see STALL_MS): then `drop` lets go of the connection.
    _arrival(p, what, drop) {
      const since = now();
      return new Promise((resolve, reject) => {
        let timer = null;
        const check = () => {
          const t = now();
          const left = Math.min(Math.max(since, this.aliveAt) + this.stallMs, since + this.deadMs) - t;
          if (left > 0) { timer = setTimeout(check, left); return; }
          const err = new Error('HttpRangeSource: ' + what + ' for ' + Math.round((t - since) / 1000) + ' s');
          err.stalled = true;
          reject(err);
          drop();
        };
        timer = setTimeout(check, this.stallMs);
        p.then((got) => {
          clearTimeout(timer);
          this.aliveAt = Math.max(this.aliveAt, now());
          resolve(got);
        }, (err) => { clearTimeout(timer); reject(err); });
      });
    }

    // One request, up to its headers.
    _request(url, init) {
      const ac = new AbortController();
      return this._arrival(fetch(url, Object.assign({ signal: ac.signal }, init)),
                           'no answer', () => ac.abort());
    }

    // One ranged GET, retried on network errors and 5xx (not 429) — five
    // attempts over ~8 s (0.5, 1, 2, 4 s plus jitter), long enough for a
    // phone to come out of a tunnel, short enough not to hang a tile slot
    // for a server that is really down. A second attempt that ends overdue
    // is the last (a minute in all when the source is silent, under 5
    // when only this request is), and so is a third 200.
    // Resolves with a verified 206 whose body has not been read yet; the
    // error thrown after the last attempt carries the last HTTP status as
    // `.status`.
    async _fetch(start, end) {
      const want = end - start + 1;
      let lastErr = null;
      let stalls = 0, unranged = 0;
      for (let attempt = 0; attempt < 5; attempt++) {
        if (attempt) {
          const wait = 500 * Math.pow(2, attempt - 1) + Math.random() * 300;
          await new Promise((r) => setTimeout(r, wait));
        }
        if (this.sourceChanged) throw this.sourceChanged;
        let res;
        try {
          // The range goes in the header (what any file server needs)
          // and, for the preview proxy, in the query string as well: a
          // CDN in front of the proxy keys its cache on the URL, and
          // Firebase Hosting is not documented to forward Range to a
          // function. Static servers ignore the query.
          const sep = this.url.indexOf('?') < 0 ? '?' : '&';
          const init = {
            headers: { Range: 'bytes=' + start + '-' + end },
            credentials: 'omit'
          };
          // Not the 200 again from the browser's HTTP cache.
          if (unranged) init.cache = 'reload';
          res = await this._request(this.url + sep + 'bytes=' + start + '-' + end, init);
        } catch (err) {
          lastErr = err;                  // network error, CORS failure, no answer
          if (err && err.stalled && ++stalls >= 2) break;
          continue;
        }
        this.stats.requests++;
        if (this.sourceChanged) {
          discardBody(res);
          throw this.sourceChanged;
        }
        if (res.status === 206) {
          const cr = parseContentRange(res.headers.get('Content-Range'));
          const etag = res.headers.get('ETag');
          const modified = res.headers.get('Last-Modified');
          const validatorChanged = this.etag && etag ? this.etag !== etag
            : this.lastModified && modified && this.lastModified !== modified;
          if (validatorChanged || (this.size && cr && cr.total > 0 && cr.total !== this.size)) {
            discardBody(res);
            const error = new Error('The remote ZIM changed while it was open. Select the map again.');
            error.status = 409;
            this.sourceChanged = error;
            throw error;
          }
          const cl = parseInt(res.headers.get('Content-Length') || '', 10);
          // A range past EOF is legitimately answered short, with
          // Content-Range telling us so (open() asks for a whole block
          // before it knows the size).
          const crOk = !!cr && cr.start === start &&
            (cr.end === end || (cr.total > 0 && cr.end === cr.total - 1 && end > cr.end));
          if (crOk || (!cr && cl === want)) {
            this.stats.bytes += cr ? cr.end - cr.start + 1 : want;
            return res;
          }
          discardBody(res);
          throw new Error('HttpRangeSource: asked for bytes=' + start + '-' + end +
            ' but got ' + (cr ? 'bytes ' + cr.start + '-' + cr.end : 'no usable Content-Range') +
            ' (Content-Length ' + cl + ')');
        }
        discardBody(res);
        if (res.status === 200) {
          // Never read: it is the whole file. A plain server that cannot do
          // ranges answers so every time; archive.org's servers do it now
          // and then, and a proxy in between passes that on, so ask again.
          lastErr = new Error('HttpRangeSource: server ignores Range requests ' +
            '(200 for bytes=' + start + '-' + end + ') — refusing to stream the whole file');
          if (++unranged >= 3) break;
          continue;
        }
        if (res.status >= 500) {
          lastErr = new Error('HTTP ' + res.status + ' from ' + this.url);
          lastErr.status = res.status;
          // A 503 with a long Retry-After is a switch or a daily quota (the
          // build worker's meter answers 3600): retrying would only spend
          // more of the quota and hold a tile slot.
          if (res.status === 503 && parseInt(res.headers.get('Retry-After') || '', 10) >= 60) {
            lastErr.upstream = true;
            throw lastErr;
          }
          continue;
        }
        const err = new Error('HTTP ' + res.status + ' from ' + this.url);
        err.status = res.status;
        // 429 is the proxy's daily quota: retrying would only hold a tile
        // slot for ~9 s. It is upstream trouble all the same.
        if (res.status === 429) err.upstream = true;
        throw err;
      }
      if (!lastErr) lastErr = new Error('HttpRangeSource: fetch failed');
      lastErr.upstream = true;   // the network or the server, not this file
      throw lastErr;
    }

    // Fallback when the 206 carried no readable Content-Range (a
    // cross-origin server not exposing it): Content-Length on a HEAD is
    // always readable.
    async _sizeFromHead() {
      try {
        const res = await this._request(this.url, { method: 'HEAD', credentials: 'omit' });
        this.stats.requests++;
        const cl = parseInt(res.headers.get('Content-Length') || '', 10);
        return (res.ok && cl > 0) ? cl : 0;
      } catch (e) {
        return 0;
      }
    }
  }

  // The body of a verified 206, at most `want` bytes (a range past EOF is
  // answered short), as an ArrayBuffer. A connection that dies after the
  // headers rejects here with a bare TypeError, and one whose next chunk is
  // overdue is cancelled; that is the network's doing, not the file's, and
  // is marked as such so the worker answers 503 rather than "ZIM error"
  // (which the viewer treats as a broken map). A slow download is not a
  // stalled one, and neither is one waiting while its neighbours download.
  async function readBody(res, want, source) {
    try {
      if (!res.body || typeof res.body.getReader !== 'function') return await res.arrayBuffer();
      const reader = res.body.getReader();
      const out = new Uint8Array(want);
      let have = 0;
      for (;;) {
        const { done, value } = await source._arrival(reader.read(), 'the download stopped',
          () => { reader.cancel().catch(() => {}); });
        if (done) break;
        if (have + value.byteLength > want) {
          reader.cancel().catch(() => {});
          throw new Error('HttpRangeSource: more than the ' + want + ' bytes asked for');
        }
        out.set(value, have);
        have += value.byteLength;
      }
      return have === want ? out.buffer : out.buffer.slice(0, have);
    } catch (err) {
      const e = (err instanceof Error) ? err : new Error(String(err));
      e.upstream = true;
      throw e;
    }
  }

  function discardBody(res) {
    try {
      if (res.body && typeof res.body.cancel === 'function') res.body.cancel().catch(() => {});
    } catch (e) {}
  }

  // "bytes 0-131071/226265704" → {start, end, total} (total -1 for "*").
  function parseContentRange(h) {
    const m = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(String(h || '').trim());
    if (!m) return null;
    return {
      start: parseInt(m[1], 10),
      end: parseInt(m[2], 10),
      total: m[3] === '*' ? -1 : parseInt(m[3], 10)
    };
  }

  global.StreetZimReader = ZimReader;
  global.StreetZimHttpSource = HttpRangeSource;
})(typeof self !== 'undefined' ? self : globalThis);
