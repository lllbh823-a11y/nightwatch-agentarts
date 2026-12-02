# NightWatch 守夜人 · SRE 作战室

华为云 AgentArts 多智能体排障、人工审批、安全拦截与复盘回流演示前端。服务拓扑、图表及轨迹组件使用 React 19、TypeScript、Vite 和 SVG。

## 本地运行

在仓库根目录运行以下命令。当前工作区的 npm 依赖已预装。

```powershell
npm --prefix web-warroom run dev
```

打开 `http://127.0.0.1:5173`。默认以 **demo** 模式连接 `http://127.0.0.1:8000`。启动探测失败时自动进入 **mock**。可复制 `.env.example` 到 `.env.local`，设置浏览器可访问的 `VITE_API_BASE_URL` 或用 `VITE_MOCK_MODE=true` 直接进入离线模式。

| 模式 | 数据和执行来源 |
| --- | --- |
| demo | BFF 本地真工具编排，靶场类型由 BFF 的 `ARENA_MODE` 控制 |
| agentarts | BFF 对接已配置的华为云 AgentArts，降级逻辑由 BFF 处理 |
| mock | 浏览器内模拟六个场景、审批和复盘，复盘保存在当前浏览器的本地存储 |

## 演示路径

1. 注入 **S2**，查看级联超时拓扑和 P99 时序，再启动排障。轨迹中的归因分数与拓扑中的 **ROOT CAUSE LOCKED** 标记对应，网关标记为「表象传导 · 拒绝误杀」。
2. 查看根因证据、动作参数和回滚预案，填写审批记录并批准。界面立即展示验收结果，并回放执行、探针、复盘和事故关闭事件。
3. 在 **S4** 查看不可信日志、安全规则及审计记录。在 **S3** 查看内存趋势与 ETA-to-OOM 倒计时。
4. 先完成 **S1** 的发布回滚，再点击恢复卡片中的 **立即演练 S6 知识飞轮复现**。轨迹会优先检索同类复盘。也可在知识飞轮库中按故障域检索，或在右栏回放事故。
5. **RESET** 清理故障和待审批项。已保存的复盘仍可检索。

## API 对接

- `GET /health` 启动时探测一次。实时快照及选中的 15 分钟指标以 2 秒间隔轮询。
- `POST /api/v1/warroom/incidents/analyze` 使用 POST SSE。前端使用 `fetch`、`ReadableStream` 和增量帧解析。
- 审批通过决策接口提交。前端以决策响应显示执行结果，并从 `GET /api/v1/warroom/incidents/{incident_id}/events?follow=false` 补齐执行日志。
- 知识飞轮库和事故索引分别使用第 3.4 节的 `/postmortems`、`/kb/search`、`/incidents`。在线 Runbook 覆盖范围由 BFF 上实际部署的语料决定。
- 如果 BFF 的拓扑仅返回指向 MySQL、Redis 的边，前端根据边渲染存储节点并标注「由链路推断」。节点级遥测等收到实际数值后才显示。
- 跨域部署时，配置 BFF 的 `BFF_CORS_ORIGINS` 允许作战室来源。HTTPS 页面使用 HTTPS BFF 地址。

## 本地验证

```powershell
npm --prefix web-warroom run typecheck
npm --prefix web-warroom test
npm --prefix web-warroom run build
npm --prefix web-warroom run preview
```

Node 24 的内置测试运行器直接加载 TypeScript 服务模块。构建产物位于 `web-warroom/dist/`。

## 容器部署

构建参数会写入静态产物。用公网、内网或反向代理的浏览器可访问地址替换示例中的 BFF 地址。

```powershell
docker build -t nightwatch-warroom --build-arg VITE_API_BASE_URL=http://127.0.0.1:8000 web-warroom
docker run --rm -p 8080:80 nightwatch-warroom
```

容器内 Nginx 监听 80。若要构建默认离线版本，可添加 `--build-arg VITE_MOCK_MODE=true`。网页字体加载失败时会使用系统回退字体。
