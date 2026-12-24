# WSL 开发环境

项目开发基线为 **WSL 2 + Ubuntu 26.04 LTS**。Git、Node.js、pnpm、Rust/Cargo、依赖安装、数据库迁移、Gateway、Worker 和测试均在发行版中执行。从 Windows 发起命令时，用 `wsl.exe -d Ubuntu` 进入已安装的 Linux 环境。

## 1. 工作副本和工具链

1. 在 Windows 运行 `wsl -l -v` 核对目标发行版与 WSL 版本，在发行版内查看 `/etc/os-release`。本机开发使用已安装的 Ubuntu 26.04 WSL 2 发行版。
2. 直接在 WSL 中打开当前 Windows 工作区 `/mnt/c/Users/QingXuanJun/Documents/Projects/JSProjects/QorkBot`，不维护第二份源码副本。SQLite、Socket、实例锁、回执、运行数据、Cargo 构建目录和原生验证夹具放在 Linux 文件系统路径；Windows 挂载目录用于编辑源码与文档。
3. 根工程已用 `.node-version` 固定 Node.js 26.13.0，用根 `package.json` 的 `packageManager` 固定 pnpm 12.25.1。Gateway 原生工程在 P0-B 阶段增加固定的 `apps/gateway/native/rust-toolchain.toml`；版本按实现阶段兼容性验证结果确定。
4. `.env.example` 保存示例变量与空凭据占位。在本地配置真实凭据，运行数据及本地配置按各自权限保存。

## 2. 初始化和检查入口

以下命令依次检查环境并初始化工作区依赖。`pnpm dev` 以根目录 `config.yaml` 启动本地 Gateway，默认仅绑定 `127.0.0.1:4317`。

```bash
bash scripts/install-toolchain.sh
bash scripts/doctor.sh
bash scripts/bootstrap.sh
```

| 入口 | 职责 |
| --- | --- |
| `scripts/doctor.sh` / `pnpm run doctor` | 检查 Ubuntu 26.04、WSL 2、Node 与 pnpm 版本及命令来源；Windows 挂载的源码工作区会给出运行数据应放在 Linux 文件系统的提示。`--native` 还检查 Rust 和 C 编译工具。CI 使用 Ubuntu 26.04 Runner。 |
| `scripts/install-toolchain.sh` | 将仓库固定版本的 Linux Node.js 与 pnpm 安装到当前用户的 `~/.local/share/qorkbot/toolchain`，校验官方 Node.js SHA-256，把 Linux 工具链路径加入 `~/.profile`，并将 pnpm store 放在 Linux home 以适配挂载的源码目录。 |
| `scripts/bootstrap.sh` / `pnpm run bootstrap` | 先执行环境检查，再使用仓库锁文件安装工作区依赖，并准备当前用户的开发数据目录。重复运行时保留已有本地配置。 |
| `pnpm dev` | 通过 `scripts/gateway-supervisor.mjs` 以根目录 `config.yaml` 启动本地 Gateway，默认 `127.0.0.1:4317`；真实 Provider 与工具模式由该配置决定。监督器监听 `src/` 与根配置变更并重启子进程；Web 的“重启 Gateway”通过退出码 75 由监督器重新拉起。 |

## 3. Linux 原生验证

在 WSL 中开发和运行 Spike 夹具，记录发行版、内核、systemd 用户管理器、cgroups v2 委派、AppArmor、用户及网络命名空间，以及本地文件系统的锁与持久化语义。测试使用专用目录与合成数据。WSL 缺乏对应能力或等价证据时，在独立 Ubuntu 26.04 主机或虚拟机上补验。原生能力以目标部署环境的隔离、启动、关闭和存储证据放行。

[产品架构](../architecture/overview.md) · [实施行动方案](../plans/action-plan.md)
