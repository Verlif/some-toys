/* 二维码同步：把 GitHub 同步配置编码成加密二维码，并提供相机/图片扫码解码 */
(function (global) {
  'use strict';
  var App = global.App = global.App || {};
  var Features = App.Features = App.Features || {};

  // 二维码内容格式：LQ1.<base64url(nonce(12) + ciphertext)>
  // 明文为 JSON（含 token / owner / repo / branch / rootDir），加前缀便于解码时快速判错
  var PREFIX = 'LQ1.';
  var PLAIN_MAGIC = 'LN1';
  var NONCE_BYTES = 12;

  // 内置密钥：由固定字符串派生（在 sha256 定义之后初始化，见下方 KEY）。
  // 只用于避免二维码被普通扫码 App 直接读出明文，
  // 前端静态资源里没有真正的秘密，详见 README「二维码同步」的安全说明。

  // ---------- UTF-8 / Base64 ----------
  function utf8Encode(text) {
    if (global.TextEncoder) return new global.TextEncoder().encode(String(text));
    var str = unescape(encodeURIComponent(String(text)));
    var bytes = new Uint8Array(str.length);
    for (var i = 0; i < str.length; i++) bytes[i] = str.charCodeAt(i);
    return bytes;
  }

  function utf8Decode(bytes) {
    if (global.TextDecoder) return new global.TextDecoder().decode(bytes);
    var str = '';
    for (var i = 0; i < bytes.length; i++) str += String.fromCharCode(bytes[i]);
    return decodeURIComponent(escape(str));
  }

  function bytesToBase64Url(bytes) {
    var binary = '';
    for (var i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
    return global.btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function base64UrlToBytes(text) {
    var normalized = String(text).replace(/-/g, '+').replace(/_/g, '/');
    while (normalized.length % 4) normalized += '=';
    var binary = global.atob(normalized);
    var bytes = new Uint8Array(binary.length);
    for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  // ---------- SHA-256（纯 JS，无依赖；用于密钥派生与流式混淆） ----------
  var SHA256_K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
  ];

  function sha256(input) {
    var bytes = input instanceof Uint8Array ? input : utf8Encode(input);
    var length = bytes.length;
    var blocks = ((length + 8) >> 6) + 1; // 至少补 0x80 + 8 字节长度
    var padded = new Uint8Array(blocks * 64);
    padded.set(bytes);
    padded[length] = 0x80;
    var bitLength = length * 8;
    var high = Math.floor(bitLength / 0x100000000);
    padded[padded.length - 8] = (high >>> 24) & 0xff;
    padded[padded.length - 7] = (high >>> 16) & 0xff;
    padded[padded.length - 6] = (high >>> 8) & 0xff;
    padded[padded.length - 5] = high & 0xff;
    padded[padded.length - 4] = (bitLength >>> 24) & 0xff;
    padded[padded.length - 3] = (bitLength >>> 16) & 0xff;
    padded[padded.length - 2] = (bitLength >>> 8) & 0xff;
    padded[padded.length - 1] = bitLength & 0xff;

    var h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
    var h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
    var w = new Uint32Array(64);

    for (var offset = 0; offset < padded.length; offset += 64) {
      for (var i = 0; i < 16; i++) {
        w[i] = ((padded[offset + i * 4] << 24) | (padded[offset + i * 4 + 1] << 16) |
          (padded[offset + i * 4 + 2] << 8) | padded[offset + i * 4 + 3]) >>> 0;
      }
      for (i = 16; i < 64; i++) {
        var s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
        var s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
      }
      var a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
      for (i = 0; i < 64; i++) {
        var S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
        var ch = (e & f) ^ (~e & g);
        var temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
        var S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
        var maj = (a & b) ^ (a & c) ^ (b & c);
        var temp2 = (S0 + maj) >>> 0;
        h = g; g = f; f = e; e = (d + temp1) >>> 0;
        d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
      }
      h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
      h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
    }

    var out = new Uint8Array(32);
    [h0, h1, h2, h3, h4, h5, h6, h7].forEach(function (value, index) {
      out[index * 4] = (value >>> 24) & 0xff;
      out[index * 4 + 1] = (value >>> 16) & 0xff;
      out[index * 4 + 2] = (value >>> 8) & 0xff;
      out[index * 4 + 3] = value & 0xff;
    });
    return out;
  }

  // ---------- 流式混淆（SHA-256 计数器模式） ----------
  // 派生密钥：固定串 → SHA-256
  var KEY = sha256(utf8Encode('like-notes-qr-sync:v1'));

  function randomBytes(size) {
    var bytes = new Uint8Array(size);
    var cryptoObj = global.crypto || global.msCrypto;
    if (cryptoObj && cryptoObj.getRandomValues) {
      cryptoObj.getRandomValues(bytes);
      return bytes;
    }
    for (var i = 0; i < size; i++) bytes[i] = Math.floor(Math.random() * 256);
    return bytes;
  }

  function xorKeystream(data, nonce) {
    var out = new Uint8Array(data.length);
    var counter = 0;
    for (var start = 0; start < data.length; start += 32, counter++) {
      var block = new Uint8Array(KEY.length + nonce.length + 4);
      block.set(KEY, 0);
      block.set(nonce, KEY.length);
      var pos = KEY.length + nonce.length;
      block[pos] = (counter >>> 24) & 0xff;
      block[pos + 1] = (counter >>> 16) & 0xff;
      block[pos + 2] = (counter >>> 8) & 0xff;
      block[pos + 3] = counter & 0xff;
      var stream = sha256(block);
      for (var i = 0; i < 32 && start + i < data.length; i++) out[start + i] = data[start + i] ^ stream[i];
    }
    return out;
  }

  function concatBytes(a, b) {
    var out = new Uint8Array(a.length + b.length);
    out.set(a, 0);
    out.set(b, a.length);
    return out;
  }

  // ---------- 载荷编解码 ----------
  function normalizeBinding(binding) {
    binding = binding || {};
    return {
      token: String(binding.token || '').trim(),
      owner: String(binding.owner || '').trim(),
      repo: String(binding.repo || '').trim(),
      branch: String(binding.branch || 'main').trim(),
      // 空字符串表示仓库根目录，只有未提供时才默认 docs
      rootDir: binding.rootDir == null ? 'docs' : String(binding.rootDir).trim()
    };
  }

  /** 把绑定配置加密成二维码内容 */
  function encodePayload(binding) {
    var payload = normalizeBinding(binding);
    var plain = utf8Encode(PLAIN_MAGIC + JSON.stringify(payload));
    var nonce = randomBytes(NONCE_BYTES);
    var cipher = xorKeystream(plain, nonce);
    return PREFIX + bytesToBase64Url(concatBytes(nonce, cipher));
  }

  /** 解析二维码内容；内容不是本站格式时抛出 Error('invalid')，解密/校验失败抛 Error('corrupt') */
  function decodePayload(text) {
    var raw = String(text || '').trim();
    if (raw.indexOf(PREFIX) !== 0) throw new Error('invalid');
    var packed;
    try {
      packed = base64UrlToBytes(raw.slice(PREFIX.length));
    } catch (err) {
      throw new Error('invalid');
    }
    if (packed.length <= NONCE_BYTES + PLAIN_MAGIC.length) throw new Error('invalid');
    var nonce = packed.slice(0, NONCE_BYTES);
    var cipher = packed.slice(NONCE_BYTES);
    var plain;
    try {
      plain = utf8Decode(xorKeystream(cipher, nonce));
    } catch (err) {
      throw new Error('corrupt');
    }
    if (plain.indexOf(PLAIN_MAGIC) !== 0) throw new Error('corrupt');
    var payload;
    try {
      payload = JSON.parse(plain.slice(PLAIN_MAGIC.length));
    } catch (err) {
      throw new Error('corrupt');
    }
    var result = normalizeBinding(payload);
    if (!result.token || !result.owner || !result.repo) throw new Error('corrupt');
    return result;
  }

  // ---------- 生成二维码（画到 canvas） ----------
  var QUIET_ZONE = 4;

  /** 把文本画到 canvas；返回 { moduleCount, pixelSize, scale }，lib 未加载时抛 Error('lib') */
  function drawQr(canvas, text, opts) {
    if (typeof global.qrcode !== 'function') throw new Error('lib');
    opts = opts || {};
    var qr = global.qrcode(0, opts.ecc || 'M');
    qr.addData(String(text));
    qr.make();
    var count = qr.getModuleCount();
    var size = opts.size || 220;
    var scale = Math.max(1, Math.floor(size / (count + QUIET_ZONE * 2)));
    var pixelSize = (count + QUIET_ZONE * 2) * scale;
    canvas.width = pixelSize;
    canvas.height = pixelSize;
    canvas.style.width = size + 'px';
    canvas.style.height = size + 'px';
    var ctx = canvas.getContext('2d');
    ctx.fillStyle = opts.light || '#ffffff';
    ctx.fillRect(0, 0, pixelSize, pixelSize);
    ctx.fillStyle = opts.dark || '#111827';
    for (var row = 0; row < count; row++) {
      for (var col = 0; col < count; col++) {
        if (qr.isDark(row, col)) {
          ctx.fillRect((col + QUIET_ZONE) * scale, (row + QUIET_ZONE) * scale, scale, scale);
        }
      }
    }
    return { moduleCount: count, pixelSize: pixelSize, scale: scale };
  }

  // ---------- 解码 ----------
  function decodeImageData(imageData, opts) {
    if (typeof global.jsQR !== 'function') throw new Error('lib');
    if (!imageData || !imageData.width || !imageData.height) return null;
    var result = global.jsQR(imageData.data, imageData.width, imageData.height, opts || { inversionAttempts: 'dontInvert' });
    return result && result.data ? String(result.data) : null;
  }

  function imageToImageData(image) {
    var maxWidth = 900;
    var width = image.naturalWidth || image.width;
    var height = image.naturalHeight || image.height;
    var ratio = Math.min(1, maxWidth / Math.max(width, 1));
    var canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(width * ratio));
    canvas.height = Math.max(1, Math.round(height * ratio));
    var ctx = canvas.getContext('2d');
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    return ctx.getImageData(0, 0, canvas.width, canvas.height);
  }

  /** 从图片元素识别二维码文本；识别不到返回 null */
  function decodeImageElement(image) {
    return decodeImageData(imageToImageData(image));
  }

  /** 从 video 当前帧识别；识别不到返回 null */
  function decodeVideoFrame(video, sampleWidth) {
    var width = video.videoWidth || 0;
    var height = video.videoHeight || 0;
    if (!width || !height) return null;
    var targetWidth = Math.min(sampleWidth || 640, width);
    var canvas = document.createElement('canvas');
    canvas.width = Math.round(targetWidth);
    canvas.height = Math.round(targetWidth * height / width);
    var ctx = canvas.getContext('2d');
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    return decodeImageData(ctx.getImageData(0, 0, canvas.width, canvas.height));
  }

  // ---------- 相机 ----------
  function isCameraSupported() {
    return !!(global.navigator && global.navigator.mediaDevices && global.navigator.mediaDevices.getUserMedia);
  }

  function cameraStream() {
    if (!isCameraSupported()) return Promise.reject(new Error('unsupported'));
    return global.navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } }
    });
  }

  function stopStream(stream) {
    if (!stream) return;
    var tracks = stream.getTracks ? stream.getTracks() : [];
    tracks.forEach(function (track) { try { track.stop(); } catch (err) { /* 忽略 */ } });
  }

  Features.QrSync = {
    PREFIX: PREFIX,
    sha256: sha256,
    utf8Encode: utf8Encode,
    utf8Decode: utf8Decode,
    encodePayload: encodePayload,
    decodePayload: decodePayload,
    drawQr: drawQr,
    decodeImageData: decodeImageData,
    decodeImageElement: decodeImageElement,
    decodeVideoFrame: decodeVideoFrame,
    isCameraSupported: isCameraSupported,
    cameraStream: cameraStream,
    stopStream: stopStream
  };
})(window);
