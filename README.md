# dsh-openai-tts

给 DeepSeek Harness (DSH) 接一个 **OpenAI 兼容的 `/v1/audio/speech`** 语音合成（TTS）后端，
让官方的「朗读」（回复下面那只听筒按钮）能出声，并可选**边生成边朗读**。

## 功能

- 注册名为 `openai-tts` 的 `text-to-speech` provider，并把
  `text-to-speech` 的 `defaultProvider` 指到它 —— 官方 **听筒按钮** 自动可用。
- **设置 → OpenAI TTS** 一页配置：
  - 接口地址（baseUrl）、API Key；
  - 模型、音色：**下拉框**，来自接口自己的 `/models` 和 `/voices`；
  - 语速：0.5× ~ 2×；
  - 并行合成：同时请求句数 **1–10**；
  - 新回复自动朗读：复选框。
- **自动扫描**：保存设置时（以及插件启动时）自动请求
  `GET <base>/models` 和 `GET <base>/voices`（后者是 GPT-SoVITS 一类服务的扩展，
  标准 OpenAI 没有），把结果写回配置并填进下拉框，不需要手填。
- **测试**按钮：合成一句「你好，这是 OpenAI TTS 的试听。」并立即播放。
- **流式自动朗读**：回复还在生成时就按句末标点切句，一句完成立刻送
  `POST /openai-tts/speak` 合成并排队播放；`/speak` 支持最多 N 路并行（设置里的 1–10），
  音频仍按原文顺序无缝衔接。自动朗读受浏览器自动播放策略影响，页面首次点击/按键后会解锁音频。

## 用法

1. 打开 **设置 → OpenAI TTS**。
2. 填接口地址（如 `http://127.0.0.1:8000/v1`；末尾 `/v1` 可有可无）、API Key，
   点「保存」→ 自动扫描模型/音色。
3. 选模型、音色、语速、并行数，点「保存」，再点「测试」确认能出声。
4. 之后任意回复用官方 **听筒按钮** 朗读；勾上「新回复自动朗读」则新回复会自动朗读。

## HTTP 路由（host 侧）

| 路由 | 方法 | 说明 |
|---|---|---|
| `/openai-tts/settings` | GET / POST | 读 / 写设置（POST 保存时自动扫描） |
| `/openai-tts/test` | POST | 用当前配置合成试听句，返回 PCM |
| `/openai-tts/speak` | POST | 合成一段文本（自动朗读用），返回 PCM |
| `/openai-tts/scan` | GET / POST | 手动触发一次模型/音色扫描（调试用） |

上游请求（以 baseUrl 归一化后的 apiRoot 为前缀）：

```
GET  <apiRoot>/models
GET  <apiRoot>/voices
POST <apiRoot>/audio/speech
```

## 配置存在哪

`<DSH_HOME>/openai-tts.json`（默认 `~/.dsh/openai-tts.json`），权限 600。
也可以由 profile 行的 `config` 提供初值；文件里的值优先。

## 兼容性

- 音频请求用 `response_format: pcm`（24 kHz / 16-bit 小端单声道），正好是 DSH 合成管线要的格式。
- 如果接口忽略 `pcm` 而返回 WAV，插件会解析 RIFF 头并把 `data` 段解成同样的 PCM；
  其他格式会直接报错而不是放出杂音。
- `speed` 作为 OpenAI 兼容字段随请求发送（仅当 ≠ 1 时）。
- 401/403 → `api-key-invalid`，402 → `quota-exceeded`，404 → `service-unavailable`，
  429/503 → `rate-limited`，408/504 → `timeout`，400/413 → `text-rejected`，其余 → `service-error`。

## 安装

把这个目录放进 DSH profile：

```sh
# 在 DSH 里：Plugins → 添加插件 → 选本地目录，或
dsh plugin --profile web add /path/to/dsh-openai-tts
```

## 局限

- 采样率按 24 kHz 固定，非 24 kHz 的接口输出会被播放成快/慢。
- 只在 DSH `0.3.0-rc.5` 上验证过。
