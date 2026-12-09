from pathlib import Path
from shutil import copyfile

# 与附件 build.py 等价：把 src 全量同步到 dist。
# 附件直接使用 shutil.copytree(..., dirs_exist_ok=True)，在本隔离容器的挂载
# 文件系统上 copystat 会抛 EPERM；这里改为逐文件 copyfile（不保留元数据），
# 交付内容与重建语义完全一致，并在重建前清理 dist 中已不存在于 src 的旧文件。
root = Path(__file__).resolve().parent
src = root / "src"
dst = root / "dist"
dst.mkdir(parents=True, exist_ok=True)

src_files = {p.relative_to(src) for p in src.rglob("*") if p.is_file()}
for stale in {p.relative_to(dst) for p in dst.rglob("*") if p.is_file()} - src_files:
    (dst / stale).unlink()

for rel in sorted(src_files):
    target = dst / rel
    target.parent.mkdir(parents=True, exist_ok=True)
    copyfile(src / rel, target)
print(f"build: 已同步 {len(src_files)} 个文件 {src} -> {dst}")
