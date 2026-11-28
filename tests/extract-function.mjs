/* 从浏览器端脚本里按函数名切出完整函数源码，放进 vm 沙箱执行。
 *
 * app.js / fare-editor.js 是无构建的浏览器脚本（顶层直接操作 document/window），
 * 不能整文件 require；沿用“只测纯函数”的思路，用花括号配平把目标函数切出来
 * 单独求值。只选不含不平衡花括号字符串/注释的纯函数，切出来的代码会在测试里
 * 用已知输入验证，等于对切取本身做了回归。
 */
import vm from 'node:vm';

export function extractFunction(source, name) {
  const marker = `function ${name}(`;
  const start = source.indexOf(marker);
  if (start < 0) throw new Error(`源码中未找到函数 ${name}`);
  let depth = 0;
  let end = -1;
  for (let index = source.indexOf('{', start); index < source.length; index += 1) {
    const char = source[index];
    if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) { end = index; break; }
    }
  }
  if (end < 0) throw new Error(`函数 ${name} 花括号不配平，切取失败`);
  return source.slice(start, end + 1);
}

export function evaluateFunctions(source, names, sandboxGlobals = {}) {
  const context = vm.createContext({ ...sandboxGlobals });
  const code = names.map(name => extractFunction(source, name)).join('\n');
  vm.runInContext(code, context, { filename: `${names.join('-')}.extracted.js` });
  return context;
}
