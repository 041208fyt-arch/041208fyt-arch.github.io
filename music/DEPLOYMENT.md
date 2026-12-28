# My Music 更新部署说明

本轮修改同时更新静态页面和 Cloudflare Worker。由于浏览器端不再发送公开可见的 Worker Key，**必须先更新 Worker，再发布 Pages 页面**。

1. 进入仓库的 `music/` 目录，使用 Wrangler 4.36.0 或更新版本部署 Worker。Worker 会在过渡期保留旧请求头名称的 CORS 预检兼容，但不再读取该头的值：

   `npx wrangler@latest deploy`

2. 确认 Worker 已成功部署，再检查健康端点：

   `https://my-music-resolver.theo-music-66fef5.workers.dev/health`

3. 再合并本轮 PR，让 GitHub Pages / Cloudflare Pages 发布新的 `index.html`。

Worker 的 `wrangler.toml` 新增了两个 Rate Limiting API 绑定：普通 API 每个 IP 每分钟 90 次，音频流每个 IP 每分钟 240 次。Cloudflare 的 Rate Limiting API 是按 Cloudflare 边缘位置近似计数，并非全球严格计数。

旧的 `MUSIC_KEY` secret 不再被 Worker 读取。为支持先部署 Worker、后更新 Pages 的顺序，Worker 暂时允许旧版页面发送 `X-Music-Key` 请求头，但完全忽略其值。确认新版页面发布并且播放正常后，可以从 Cloudflare 删除旧 secret；不要把它重新写回前端代码或提交到仓库。

回归测试在仓库根目录执行：

`npm test --prefix music`
