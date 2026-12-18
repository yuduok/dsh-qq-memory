#!/usr/bin/env node
/**
 * dsh-qq-memory client bundle 构建脚本。
 *
 * 把 `src/client/index.js`（ESM，源码可 import shared/protocol.js 常量）用 esbuild
 * 打成 CJS，再包上 dsh ModuleLoader 的工厂外壳：
 *
 *   window.__ModuleLoader__.load({
 *     id: <package.json name>,
 *     factory: (require) => {
 *       var module = { exports: {} };   // ← 必须：真实 materialize 只以 (require) 调用工厂，
 *       var exports = module.exports;   //   浏览器作用域没有 module/exports 绑定
 *       ...esbuild CJS 产物...
 *       return module.exports;
 *     },
 *   });
 *
 * react 保持 external（宿主前端种子表提供 require('react')），其余依赖全部内联。
 * id 必须等于包名（dsh-client-modules 按包名校验注册，否则报 “loaded without registering”）。
 *
 * 构建结束后默认在干净 vm 上下文做物化冒烟（只注入 window.__ModuleLoader__ 与
 * require('react') 种子），断言 apply 注册了槽位且无 ReferenceError；
 * 加 `--no-verify` 可跳过（不推荐）。
 *
 * 可重复执行：每次都覆盖 lib/client.js。
 */
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const packageDir = join(scriptDir, '..');
const entryFile = join(packageDir, 'src', 'client', 'index.js');
const outputFile = join(packageDir, 'lib', 'client.js');

const pkg = JSON.parse(await readFile(join(packageDir, 'package.json'), 'utf8'));
const packageId = pkg.name;
if (typeof packageId !== 'string' || packageId.length === 0) {
  console.error('[build-client] package.json 缺少 name');
  process.exit(1);
}

let esbuild;
try {
  esbuild = await import('esbuild');
} catch (err) {
  console.error('[build-client] 未找到 esbuild。请在仓库根目录执行 `pnpm install`（esbuild 是 workspace devDependency），或在本包内 `pnpm add -D esbuild`。');
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}

const result = await esbuild.build({
  entryPoints: [entryFile],
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'browser',
  target: ['es2022'],
  // react 由宿主前端种子表提供；其余依赖内联
  external: ['react', 'react/jsx-runtime'],
  legalComments: 'none',
  charset: 'utf8',
  logLevel: 'silent',
  sourcemap: false,
});

const body = result.outputFiles[0].text;
const banner = `/* dsh-qq-memory client bundle —— 由 scripts/build-client.mjs 生成，请勿手改。 */
window.__ModuleLoader__.load({
\tid: ${JSON.stringify(packageId)},
\tfactory: (require) => {
\t\tvar module = { exports: {} };
\t\tvar exports = module.exports;
`;
const footer = `\t\treturn module.exports;
\t}
});
`;
const bundle = `${banner}${body}${body.endsWith('\n') ? '' : '\n'}${footer}`;

await mkdir(dirname(outputFile), { recursive: true });
await writeFile(outputFile, bundle, 'utf8');
const bytes = Buffer.byteLength(bundle);
console.log(`[build-client] 已生成 ${outputFile}`);
console.log(`[build-client] id=${packageId} · ${(bytes / 1024).toFixed(1)} KB (${bytes} bytes)`);

const verify = !process.argv.includes('--no-verify');
if (verify) {
  await verifyMaterialization(bundle);
  console.log('[build-client] vm 物化冒烟通过：apply 已注册槽位，无 ReferenceError');
}

/**
 * 干净 vm 物化冒烟：
 * - 沙箱只有 window.__ModuleLoader__ / console，没有 module / exports / require / process；
 * - 捕获 load 注册，用单参 factory(require) 物化（react 用最小种子）；
 * - 在假 ctx 上执行 apply，断言 sidebar.panellist / main / settings.section 注册的元数据；
 * - 触发侧栏图标点击，断言 layout.selectPanel('qq-memory') 被调用。
 */
async function verifyMaterialization(code) {
  const registrations = [];
  const cleanups = [];
  const fakeLayout = {
    selected: null,
    selectPanel(id) {
      fakeLayout.selected = id;
    },
  };
  const fakeSlots = {
    inject(name, callback) {
      const effect = callback();
      if (typeof effect === 'function') cleanups.push(effect);
      return () => {};
    },
    register(metadata, component) {
      registrations.push({ metadata, component });
      return () => {};
    },
  };
  const fakeCtx = {
    slots: fakeSlots,
    get() {
      // 模拟 layout 服务在 apply 时尚未就绪（真实加载顺序不确定）
      return undefined;
    },
    inject(deps, callback) {
      // 服务就绪后 cordis 会带作用域上下文调用回调
      const dispose = callback({ layout: fakeLayout });
      if (typeof dispose === 'function') cleanups.push(dispose);
      return () => {};
    },
    effect(callback) {
      const dispose = callback();
      if (typeof dispose === 'function') cleanups.push(dispose);
      return () => {};
    },
  };

  const reactSeed = {
    createElement: (...args) => ({ type: 'element', args }),
    useState: () => [undefined, () => {}],
    useEffect: () => {},
    useMemo: (factory) => factory(),
    useRef: (value) => ({ current: value }),
    useCallback: (callback) => callback,
  };

  const loaded = [];
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(registration) {
          loaded.push(registration);
        },
      },
    },
    console,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: 'lib/client.js' });

  assert.equal(loaded.length, 1, 'bundle 必须且只能调用一次 window.__ModuleLoader__.load');
  const registration = loaded[0];
  assert.equal(registration.id, packageId, 'ModuleLoader 注册 id 必须等于包名');
  assert.equal(typeof registration.factory, 'function', 'factory 必须是函数');

  // 真实 materialize 只传 (require) 单参；沙箱里没有 module/exports 绑定
  const exported = registration.factory((specifier) => {
    if (specifier === 'react') return reactSeed;
    throw new Error(`unexpected require(${specifier})`);
  });
  assert.equal(typeof exported.apply, 'function', 'client 半必须导出 apply 函数');
  assert.ok(Array.isArray(exported.inject), 'client 半必须导出 inject 数组');
  assert.equal(exported.name, 'dsh-qq-memory-client', 'client 半 name 不符合预期');

  exported.apply(fakeCtx);

  const byName = new Map(registrations.map((item) => [item.metadata?.name, item.metadata]));
  for (const required of ['sidebar.panellist', 'main', 'settings.section']) {
    assert.ok(byName.has(required), `apply 未注册槽位：${required}`);
  }
  assert.equal(byName.get('sidebar.panellist').id, 'qq-memory');
  assert.equal(byName.get('sidebar.panellist').label, '群记忆');
  assert.equal(byName.get('sidebar.panellist').order, 11);
  assert.equal(byName.get('main').key, 'qq-memory');
  assert.equal(typeof registrations[0].component, 'function', '槽位组件必须是函数组件');

  // 侧栏图标点击 → layout.selectPanel('qq-memory')（load 外未注入 module/exports 也须工作）
  const sidebarEntry = registrations.find((item) => item.metadata?.name === 'sidebar.panellist');
  const icon = sidebarEntry.component({ size: 16, active: false });
  const iconProps = icon?.args?.[1];
  assert.equal(typeof iconProps?.onClick, 'function', '侧栏图标必须可点击');
  iconProps.onClick();
  assert.equal(fakeLayout.selected, 'qq-memory', '点击侧栏入口应调用 layout.selectPanel("qq-memory")');

  // 卸载清理不得抛错
  for (const dispose of cleanups.reverse()) dispose();
}
