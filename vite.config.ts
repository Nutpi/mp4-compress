import { defineConfig } from 'vite';

export default defineConfig({
  // 资源用相对路径引用，这样构建产物放在任何静态托管的子路径下都能直接打开。
  base: './',
  server: {
    watch: {
      // 开发服务器运行时跑 `npm run build` 会写 dist/index.html，
      // 不忽略的话它会当成页面文件变了，触发整页刷新。
      ignored: ['**/dist/**'],
    },
  },
});
