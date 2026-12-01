import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));
const cache = join(process.env.LOCALAPPDATA || homedir(), "OpenIDEA", "start-tools");
const nodeVersion = "22.23.5";
const pnpmVersion = "11.28.12";
const rustToolchain = "1.97-x86_64-pc-windows-msvc";

// 执行命令并检查结果
function run(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: root, stdio: "inherit", ...options });
  if (result.error) throw result.error;
  if (result.status === 8012) throw new Error("Windows Installer 正忙，请等待其他安装完成后重新运行 node start.js。");
  if (result.status !== 0) throw new Error(`${command} 执行失败（退出码 ${result.status ?? "未知"}）`);
  return result;
}

// 执行命令并获取输出
function output(command, args) {
  const result = spawnSync(command, args, { cwd: root, encoding: "utf8", windowsHide: true });
  return result.status === 0 ? result.stdout.trim() : "";
}

try {
  if (process.platform !== "win32" || process.arch !== "x64") {
    throw new Error("此启动脚本目前仅支持 Windows x64。");
  }
  mkdirSync(cache, { recursive: true });

  const nodeDir = join(cache, `node-v${nodeVersion}-win-x64`);
  const nodeExe = join(nodeDir, "node.exe");
  if (process.versions.node !== nodeVersion && process.execPath.toLowerCase() !== nodeExe.toLowerCase()) {
    if (!existsSync(nodeExe)) {
      console.log(`正在下载 Node.js ${nodeVersion}……`);
      const archiveName = `node-v${nodeVersion}-win-x64.zip`;
      const archive = join(cache, archiveName);
      const sums = join(cache, `node-v${nodeVersion}-SHASUMS256.txt`);
      const base = `https://nodejs.org/dist/v${nodeVersion}`;
      // 执行命令并检查结果
      run("curl.exe", ["-fL", "--retry", "3", "-o", sums, `${base}/SHASUMS256.txt`]);
      // 执行命令并检查结果
      run("curl.exe", ["-fL", "--retry", "3", "-o", archive, `${base}/${archiveName}`]);
      const expected = readFileSync(sums, "utf8").split(/\r?\n/).find((line) => line.endsWith(`  ${archiveName}`))?.split(/\s+/)[0];
      const actual = createHash("sha256").update(readFileSync(archive)).digest("hex");
      if (!expected || actual !== expected) throw new Error("Node.js 下载文件校验失败。");
      // 执行命令并检查结果
      run("tar.exe", ["-xf", archive, "-C", cache]);
      if (!existsSync(nodeExe)) throw new Error("Node.js 解压失败。");
    }
    // 执行命令并检查结果
    run(nodeExe, [fileURLToPath(import.meta.url)]);
    process.exit(0);
  }

  process.env.PATH = `${dirname(process.execPath)};${join(homedir(), ".cargo", "bin")};${process.env.PATH || ""}`;
  const vswhere = join(process.env["ProgramFiles(x86)"], "Microsoft Visual Studio", "Installer", "vswhere.exe");
  // 执行命令并获取输出
  let compiler = output(vswhere, ["-latest", "-products", "*", "-requires", "Microsoft.VisualStudio.Component.VC.Tools.x86.x64", "-property", "installationPath"]);
  if (!compiler) {
    console.log("正在准备 Visual Studio C++ 编译工具，可能需要管理员授权并耗费较长时间……");
    // 执行命令并获取输出
    const installed = output(vswhere, ["-latest", "-products", "*", "-property", "installationPath"]);
    const installer = installed ? join(dirname(vswhere), "setup.exe") : join(cache, "vs_BuildTools.exe");
    if (!installed) {
      // 执行命令并检查结果
      run("curl.exe", ["-fL", "--retry", "3", "-o", installer, "https://aka.ms/vs/17/release/vs_BuildTools.exe"]);
    }
    const args = installed ? ["modify", "--installPath", installed] : [];
    // 执行命令并检查结果
    run(installer, [...args, "--add", "Microsoft.VisualStudio.Workload.VCTools", "--includeRecommended", "--passive", "--norestart", ...(!installed ? ["--wait"] : [])]);
    // 执行命令并获取输出
    compiler = output(vswhere, ["-latest", "-products", "*", "-requires", "Microsoft.VisualStudio.Component.VC.Tools.x86.x64", "-property", "installationPath"]);
    if (!compiler) throw new Error("C++ 编译工具安装未完成，请检查 Visual Studio 安装器。");
  }

  // 执行命令并获取输出
  if (!output("rustup", ["--version"])) {
    console.log("正在安装 Rust……");
    const installer = join(cache, "rustup-init.exe");
    // 执行命令并检查结果
    run("curl.exe", ["-fL", "--retry", "3", "-o", installer, "https://static.rust-lang.org/rustup/dist/x86_64-pc-windows-msvc/rustup-init.exe"]);
    // 执行命令并检查结果
    run(installer, ["-y", "--profile", "minimal", "--default-host", "x86_64-pc-windows-msvc", "--default-toolchain", rustToolchain, "--no-modify-path"]);
  }
  // 执行命令并获取输出
  if (!output("rustup", ["run", rustToolchain, "rustc", "--version"])) {
    console.log(`正在安装 Rust ${rustToolchain}……`);
    // 执行命令并检查结果
    run("rustup", ["toolchain", "install", rustToolchain, "--profile", "minimal"]);
  }
  process.env.RUSTUP_TOOLCHAIN = rustToolchain;

  const pnpmCli = join(cache, "node_modules", "pnpm", "bin", "pnpm.cjs");
  const pnpmPackage = join(cache, "node_modules", "pnpm", "package.json");
  if (!existsSync(pnpmCli) || !existsSync(pnpmPackage) || JSON.parse(readFileSync(pnpmPackage, "utf8")).version !== pnpmVersion) {
    console.log(`正在安装 pnpm ${pnpmVersion}……`);
    const npmCli = join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
    if (!existsSync(npmCli)) throw new Error("当前 Node.js 缺少 npm，请安装完整 Node.js。");
    // 执行命令并检查结果
    run(process.execPath, [npmCli, "install", "--prefix", cache, "--no-save", "--no-package-lock", "--ignore-scripts", `pnpm@${pnpmVersion}`]);
  }
  if (!existsSync(join(root, "node_modules", "@tauri-apps", "cli", "package.json"))) {
    console.log("正在安装项目依赖……");
    // 执行命令并检查结果
    run(process.execPath, [pnpmCli, "install", "--frozen-lockfile"]);
  }
  console.log("正在启动 OpenIDEA，首次编译可能需要较长时间……");
  // 执行命令并检查结果
  run(process.execPath, [pnpmCli, "tauri", "dev"]);
} catch (error) {
  console.error(`启动失败：${error.message}`);
  process.exitCode = 1;
}
