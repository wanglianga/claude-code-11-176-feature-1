import ReactDOM from 'react-dom/client';
import App from './App';
import './styles.css';
import { metrics } from './metrics';

metrics.start();

// 发布版不启用 StrictMode：双挂载会让 TileStore / 瓦片请求在两次 effect 中
// 各建一份实例，调试期难以区分“缓存命中却被判未命中”的真实问题。
ReactDOM.createRoot(document.getElementById('root')!).render(<App />);
