function a(cb){ return Promise.resolve(1).then(function (r) { return r; }).then(function (x) { return r + x; }); }
