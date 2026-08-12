# TODO - 未来增强

## 音频指纹匹配（高优先级）

**目标**：通过音频指纹实现精确的歌曲版本匹配，替代基于字符串的版本后缀过滤。

**背景**：
- 当前使用 `VERSION_SUFFIX_RE` 过滤非原版（lofi/acoustic/remix等），但无法穷举所有后缀
- 时长匹配可以覆盖 90% 场景，但极端情况（时长恰好相同的不同版本）仍需更精确的方案

**技术方案**：

### 1. Chromaprint / fpcalc
```bash
# Docker 容器中安装
apk add --no-cache chromaprint

# Node.js 调用
const { execFile } = require('child_process');
execFile('fpcalc', ['-length', '30', audioUrl], (err, stdout) => {
  // stdout: FILE=... DURATION=30 FINGERPRINT=AQADt...
});
```

### 2. 实现步骤
1. **参考指纹获取**：从 NeteaseCloudMusicApi 获取原曲的参考指纹（如果可用），或下载前 30s 生成
2. **搜索结果验证**：下载搜索结果的前 30s，生成指纹并比较
3. **Hamming 距离**：指纹相似度 > 0.8 则认为是同一版本

### 3. 优缺点
**优点**：
- 音频内容级别的匹配，准确度最高
- 能区分同名但编曲完全不同的版本

**缺点**：
- 需要下载音频片段（30s），增加网络开销
- 每首歌额外耗时 2-5 秒
- 需要在 Docker 镜像中安装 chromaprint

### 4. 集成点
- `docker-unblock-api.js`：`getKuwoSongId` / `getKugouSongId` 函数
- `docker-auto-detect.js`：`getUnlockUrl` 函数

**优先级**：P1（时长匹配上线后，根据误判率决定是否启用）

**预估工作量**：2-3 小时

---

## 其他待办

### 云盘去重优化
- 当前：ID + 名称/歌手模糊匹配
- 优化：添加时长匹配作为辅助验证

### 手动检测性能
- 当前：15 并发，无 sleep
- 优化：动态调整并发数（根据成功率）

### 持久化容器修改
- 将 `docker-unblock-api.js` 和 `docker-auto-detect.js` 的修改同步到 Dockerfile
- 重新构建镜像，确保重启后配置不丢失
