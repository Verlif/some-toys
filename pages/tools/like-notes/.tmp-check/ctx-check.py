import re, glob
lines = open('js/app.js', encoding='utf-8').read().split('\n')
start = None
for i, ln in enumerate(lines):
    if re.match(r'^\s*ctx\s*=\s*\{', ln):
        start = i
        break
print('ctx 起始行:', start + 1 if start is not None else None)
depth = 0
end = None
for j in range(start, len(lines)):
    depth += lines[j].count('{') - lines[j].count('}')
    if depth == 0 and j > start:
        end = j
        break
print('ctx 结束行:', end + 1 if end is not None else None)
body = '\n'.join(lines[start:end + 1])
keys = set(re.findall(r'(?:^|[\s{,])([A-Za-z_$][\w$]*)\s*:', body))
used = {}
for f in sorted(glob.glob('js/features/*.js')):
    src = open(f, encoding='utf-8').read()
    for name in re.findall(r'ctx\.([A-Za-z_$][\w$]*)', src):
        used.setdefault(name, set()).add(f)
dynamic = {'store', 'client', 'folders', 'editor', 'images', 'explorer', 'settingsPanel', 'binding'}
missing = {k: sorted(v) for k, v in used.items() if k not in keys and k not in dynamic}
print('ctx 静态导出:', len(keys), ' features 引用:', len(used))
for k, v in sorted(missing.items()):
    print('缺失:', k, v)
print('OK' if not missing else '有问题')
