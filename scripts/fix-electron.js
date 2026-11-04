const fs = require('fs');
const path = require('path');

const electronSource = path.join(__dirname, '..', 'node_modules', 'electron');
// 不再硬编码他人机器路径（原 D:/NetOps-Platform-Release/...）。
// 发布产物目录可通过环境变量 NETOPS_RELEASE_DIR 指定，默认回退到本项目 release/win-unpacked。
const winUnpackedDir = process.env.NETOPS_RELEASE_DIR
  || path.resolve(__dirname, '..', 'release', 'win-unpacked');
const electronDest = path.join(winUnpackedDir, 'resources', 'app', 'node_modules', 'electron');

console.log('Fixing electron module for packaged app...');

// Files needed for electron module
const files = [
  'index.js',
  'path.txt',
  'package.json',
  'cli.js',
  'LICENSE',
  'README.md',
  'checksums.json'
];

// Create destination directory
if (!fs.existsSync(electronDest)) {
  fs.mkdirSync(electronDest, { recursive: true });
}

// Create dist directory inside electron module
const distDir = path.join(electronDest, 'dist');
if (!fs.existsSync(distDir)) {
  fs.mkdirSync(distDir, { recursive: true });
}

// Copy electron module files
for (const file of files) {
  const src = path.join(electronSource, file);
  const dest = path.join(electronDest, file);
  if (fs.existsSync(src)) {
    fs.copyFileSync(src, dest);
    console.log('Copied:', file);
  }
}

// Copy NetOpsPlatform.exe to electron/dist folder
// This is needed because electron's index.js expects the exe in node_modules/electron/dist/
const exeSource = path.join(winUnpackedDir, 'NetOpsPlatform.exe');
const exeDest = path.join(distDir, 'NetOpsPlatform.exe');
if (fs.existsSync(exeSource)) {
  fs.copyFileSync(exeSource, exeDest);
  console.log('Copied NetOpsPlatform.exe to electron/dist/');
}

// Fix path.txt to point to NetOpsPlatform.exe
fs.writeFileSync(path.join(electronDest, 'path.txt'), 'NetOpsPlatform.exe');
console.log('Set path.txt to NetOpsPlatform.exe');

console.log('Done!');
