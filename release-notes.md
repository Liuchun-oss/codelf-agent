新增功能
1. 输入框新增「推理强度」下拉（首页新对话页与对话内输入框都有）：四档 low / medium / high / max。对话内的选择只影响当前对话（会随会话保存），首页的选择作为新对话的预设；默认「跟随模型」即用模型配置里的档位。自动适配各家参数：OpenAI 系走 reasoning_effort（Responses 走 reasoning.effort）、Kimi K3 走顶层 reasoning_effort、DeepSeek 走 thinking + reasoning_effort、Claude 换算成 thinking.budget_tokens 预算；端点不认这个参数时会自动去掉重试一次并记住该端点，不再每轮吃 400。设置里的「思考强度」也统一成这四档
2. 联网搜索新增「自建 SearXNG」后端：在 设置 → 联网搜索 填入实例地址（如 https://your-host/searx）即可，自动模式把自建 SearXNG 排在第一位，之后依次是智谱、阿里云 IQS、Brave、DuckDuckGo
3. 设置 → Agent 行为 新增「提问等待超时（分钟）」：问答工具（AskUserQuestion / ask_user）超过该时长仍无人回复，才自动回填「用户暂时离开」让 AI 自行决定；填 0 表示一直等待，直到你回答或手动中断（默认 5 分钟）。微信通道的确认超时同步跟随此设置
4. 历史对话改为按需加载：启动时只解析最近 30 个会话的消息，更早的会话在列表里照常显示，点开时才读盘加载，缓解会话越来越多后启动卡顿、甚至闪退的问题

优化与修复
1. 终端 / PowerShell / 后台任务的输出被截断时，完整输出会落盘并在结果里附上文件路径与行数，提示 AI 用 read_file 的 offset/limit 分页续读，而不是反复重跑同一条命令
2. 图片发送前的校验更严格：除了格式白名单，还会核对 base64 编码与图片文件头签名，残缺或伪造的图片不会再让整条请求 400
3. 工具耗时回显：Sleep 工具的耗时改为秒显示（如 1.5s、3s）
