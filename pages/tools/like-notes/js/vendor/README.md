# 内置第三方库（vendor）

本目录存放离线内置的第三方库，页面不引用任何 CDN。所有文件按 `index.html` 中的顺序直接以经典脚本加载。

## qrcode-generator.min.js

- 包：`qrcode-generator@1.4.4`（`qrcode.js`）
- 作者：Kazuhiko Arase
- 许可：MIT
- 来源：https://www.npmjs.com/package/qrcode-generator
- 用途：生成二维码矩阵，本项目只用 `qrcode(0, 'M')` + `addData` + `make` + `getModuleCount` + `isDark`，绘制交给 `js/features/qr-sync.js`
- 文件为 jsDelivr 的 Terser 压缩版，原文件对应 `/npm/qrcode-generator@1.4.4/qrcode.js`

MIT License

Copyright (c) 2009 Kazuhiko Arase

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## jsqr.min.js

- 包：`jsqr@1.4.0`（`dist/jsQR.js`）
- 作者：Cosmo Wolfe 等
- 许可：Apache-2.0，全文见同目录 `LICENSE-jsQR-Apache-2.0.txt`
- 来源：https://github.com/cozmo/jsQR
- 用途：从相机帧或图片中解码二维码（全局 `jsQR`）
- 文件为 jsDelivr 的 Terser 压缩版，原文件对应 `/npm/jsqr@1.4.0/dist/jsQR.js`
