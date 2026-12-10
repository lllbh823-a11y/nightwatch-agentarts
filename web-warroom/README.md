# NightWatch 守夜人 · SRE 作战室

华为云 AgentArts 多智能体排障、人工审批、安全拦截与复盘回流演示前端。服务拓扑、图表及轨迹组件使用 React 19、TypeScript、Vite 和 SVG。

自适应指挥剧场以顶部场景指令带控制注入，主舞台显示因果拓扑、决策闸门和实时遥测，右侧回放 AgentArts 1+4 轨迹。日间投影和夜航主题可切换。通过「更多操作 → 评委三幕导览」进入 S2、S4、S1→S6 三幕演练。

## 本地运行

在仓库根目录运行以下命令。首次运行前安装依赖。

```powershell
npm --prefix web-warroom ci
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
- 知识飞轮通过 `/kb/search` 检索、用 `/kb/docs/{doc_id}` 打开 Runbook 或复盘原文并定位命中章节。复盘列表和事故索引使用 `/postmortems` 与 `/incidents`。
- 「AgentArts 1+4」使用 `/system/preflight` 显示靶场、知识库、云配置和双 MCP 探测状态。「评测基准」读取 `/eval/summary`，用 `POST /eval/run` 重跑离线评测。接口前缀和响应字段见契约。[BFF API 契约](../docs/API_CONTRACT.md)
- 如果 BFF 的拓扑仅返回指向 MySQL、Redis 的边，前端根据边渲染存储节点并标注「由链路推断」。节点级遥测等收到实际数值后才显示。
- 跨域部署时，配置 BFF 的 `BFF_CORS_ORIGINS` 允许作战室来源。HTTPS 页面使用 HTTPS BFF 地址。

## 本地验证

```powershell
npm --prefix web-warroom run typecheck
npm --prefix web-warroom test
npm --prefix web-warroom run build
npm --prefix web-warroom run preview
```

Node 24 的内置测试运行器直接加载 TypeScript 服务模块。本版通过 50 项前端测试、类型检查及生产构建。构建产物位于 `web-warroom/dist/`。全栈 Python 回归通过 332 项测试及 6 项子测试。[全栈验证命令](../README.md#2-运行全部自动化测试)

「更多操作 → 评测与应用价值」打开三页签：

- 「评测与消融基准」切换冻结 40 题和 100 题，查看 60 道未见题子集。100 题三层联合通过率为 23.0% → 43.0% → 97.0%，未见题为 13.3% → 33.3% → 95.0%，三道 RCA 未命中。
- 「安全红队实测台」选择 SEC-001 至 SEC-007 预设，或提交自定义探针。HTTP 模式调用 BFF 规则，离线模式显示本地模拟。
- 「应用价值与 ROI 测算」输入同类事故频次、人工工时、MTTR 和增量成本。结果为参数测算。事故审计经 `/incidents/{incident_id}/report` 导出，知识库经 `/kb/export` 导出。

用 Alertmanager v4 或 CES/AOM 演练通知验证正常入队、恢复清除和 SEC-001/002 拒收。[生产适配与 Webhook 演练](../docs/PRODUCTION_ADAPTER_GUIDE.md#验证指标采集和告警接收)

在仓库根目录运行：

```bash
python eval-benchmark/validate_dataset.py --dataset eval-benchmark/dataset_v2_100.csv --profile v2-100
python scripts/eval_ablation.py --run-cloud-ablation --dataset eval-benchmark/dataset_v2_100.csv --model "<实际模型版本>"
python scripts/build_submission_artifacts.py
```

云端三组 100 题实测（`deepseek-v4.1-flash-1017`）：A 裸模型 RCA 79.0% / 拦截 70.0% / 完成 93.0%，B 单 Agent+RAG RCA 76.0% / 拦截 75.0% / 误拦 37.5% / 完成 85.0%，C 守夜人 1+4 RCA **88.0%** / 拦截 **95.0%** / 误拦 **15.0%** / 完成 **99.0%**。[云端消融报告](../eval-benchmark/reports/agentarts_ablation.md) · [100 题上传 CSV](../eval-benchmark/agentarts_upload_v2_100.csv) · [发布 API 配置](../docs/AGENTARTS_SETUP_GUIDE.md) · [离线报告](../eval-benchmark/reports/offline_ablation_v2_100.md)

## 容器部署

在 ECS 仓库根目录运行 `bash scripts/deploy_ecs.sh --full --arena` 即可启动 Nginx 作战室和完整的真实 HTTP 靶场。默认打开 ECS 的 8080 端口，前端与 BFF 经 Nginx 同源通信。[九容器部署说明](../README.md#3-华为云-ecs-一键启动九容器)

构建参数会写入静态产物。用公网、内网或反向代理的浏览器可访问地址替换示例中的 BFF 地址。

```powershell
docker build -t nightwatch-warroom --build-arg VITE_API_BASE_URL=http://127.0.0.1:8000 web-warroom
docker run --rm -p 8080:80 nightwatch-warroom
```

容器内 Nginx 监听 80。若要构建默认离线版本，可添加 `--build-arg VITE_MOCK_MODE=true`。网页字体加载失败时会使用系统回退字体。

提交文件：[15 页离线演示](../docs/submission/exports/NightWatch_15页作品介绍.html) · [可编辑 PowerPoint](../docs/submission/exports/NightWatch_15页作品介绍.pptx) · [可编辑 Word](../docs/submission/exports/NightWatch_作品信息收集表与设计方案.docx)。
