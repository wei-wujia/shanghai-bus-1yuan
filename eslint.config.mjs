/* ESLint 平面配置。
 *
 * dist 下的脚本是浏览器环境、无构建直接手改；tests 是 Node 环境。规则刻意
 * 保守：只开“真错误”级检查（未定义变量、重复声明、重复键、不可达代码），
 * 风格问题留给人工，避免在无构建工作流里制造修改噪音。no-unused-vars 只给
 * 警告且不计参数与 catch 形参——本仓库大量静默的空 catch 块。
 */
const browserGlobals = {
  window: 'readonly', document: 'readonly', localStorage: 'readonly',
  navigator: 'readonly', location: 'readonly', history: 'readonly',
  fetch: 'readonly', URL: 'readonly', URLSearchParams: 'readonly',
  performance: 'readonly', requestAnimationFrame: 'readonly',
  cancelAnimationFrame: 'readonly', setTimeout: 'readonly',
  clearTimeout: 'readonly', setInterval: 'readonly', clearInterval: 'readonly',
  console: 'readonly', CustomEvent: 'readonly', Event: 'readonly',
  Blob: 'readonly', File: 'readonly', FormData: 'readonly',
  confirm: 'readonly', alert: 'readonly',
  // UMD 模块在 Node 测试里用 module.exports 导出。
  module: 'readonly',
  // 标准 Web API：map-plus 的路径平滑与检索索引会用到。
  TextEncoder: 'readonly', DOMMatrixReadOnly: 'readonly',
  // transit-planner.js 挂到 window 上的规划器，app.js 直接裸用。
  TransitPlanner: 'readonly'
};

const nodeGlobals = {
  console: 'readonly', process: 'readonly', Buffer: 'readonly', URL: 'readonly',
  performance: 'readonly', setTimeout: 'readonly', clearTimeout: 'readonly',
  setInterval: 'readonly', clearInterval: 'readonly'
};

export default [
  {
    files: ['bus_visualization/dist/**/*.js'],
    languageOptions: { ecmaVersion: 2023, sourceType: 'script', globals: browserGlobals },
    rules: {
      'no-undef': 'error',
      'no-redeclare': 'error',
      'no-dupe-keys': 'error',
      'no-dupe-args': 'error',
      'no-unreachable': 'error',
      'no-constant-condition': 'error',
      'no-unused-vars': ['warn', { args: 'none', caughtErrors: 'none' }]
    }
  },
  {
    // app.js 直接裸用 CDN 引入的 Leaflet；map-plus.js 头部另有 /* global */
    // 契约注释声明它从 app.js 复用的全局，两者都不要在配置里重复声明，
    // 否则 no-redeclare 会把内联声明当成重复定义报错。
    files: ['bus_visualization/dist/app.js'],
    languageOptions: { globals: { L: 'readonly' } }
  },
  {
    files: ['tests/**/*.mjs'],
    languageOptions: { ecmaVersion: 2023, sourceType: 'module', globals: nodeGlobals },
    rules: {
      'no-unused-vars': ['warn', { args: 'none', caughtErrors: 'none' }]
    }
  }
];
