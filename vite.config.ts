import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// 发布版构建：dist/ 由静态服务器（含 Docker 内 nginx）直接托管
export default defineConfig({
  plugins: [react()],
  server: {
    host: '0.0.0.0',
    port: 5173,
    // 该容器挂载文件系统 inotify 不可靠且轮询会在海量瓦片上空耗，
    // 因此开发期不依赖 HMR：修改 src 后重启 `npm run dev` 即可；发布构建不受影响
  },
  build: {
    target: 'es2020',
    sourcemap: false,
    chunkSizeWarningLimit: 1200,
  },
});
