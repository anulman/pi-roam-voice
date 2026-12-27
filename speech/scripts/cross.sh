#!/bin/bash
# Builds pi-speech for every system on one Linux machine, into the plugin's bin/ (or $OUT). For trying out: what ships is
# built and tried by CI on machines of each kind (.github/workflows/speech.yml).
# Needs rustup and zig (https://ziglang.org, 0.13 or newer), which stands in for each system's C compiler and libraries.
# speech/scripts/cross.sh [name ...]   linux-x64 linux-arm64 darwin-arm64 darwin-x64 windows-x64 windows-arm64
set -euo pipefail
cd "$(dirname "$0")/.."
out=${OUT:-$PWD/../bin}
target_dir=$(cargo metadata --no-deps --format-version 1 | sed 's/.*"target_directory":"\([^"]*\)".*/\1/')
zig=$(command -v "${ZIG:-zig}")
zig_lib=$("$zig" env | grep -oE '"?\.?lib_dir"?[ :=]+"[^"]+' | sed 's/.*"//')
work=$target_dir/cross
mkdir -p "$work/mac/usr/lib" "$out"
command -v cargo-zigbuild > /dev/null || cargo install --locked cargo-zigbuild

# macOS: Rust's own lld and zig's list of what the system library has. zig's linker crashes on this program (0.13 to 0.15).
cp "$zig_lib/libc/darwin/libSystem.tbd" "$work/mac/usr/lib/"
for library in c m iconv; do ln -sf libSystem.tbd "$work/mac/usr/lib/lib$library.tbd"; done
lld=$(find "$(rustc --print sysroot)" -name rust-lld | head -1)
cat > "$work/mac-link" << EOF
#!/bin/bash
args=()
for arg in "\$@"; do
	case "\$arg" in
		-Wl,*) IFS=, read -ra parts <<< "\${arg#-Wl,}"; args+=("\${parts[@]}") ;;
		-nodefaultlibs | -m64 | -fuse-ld=* | -mmacosx-version-min=* | --target=*) ;;
		*) args+=("\$arg") ;;
	esac
done
exec "$lld" -flavor darwin -syslibroot "$work/mac" -platform_version macos 11.0 14.0 -adhoc_codesign "\${args[@]}"
EOF
printf '#!/bin/bash\nexec "%s" cc -target "$ZIG_TARGET" -fno-sanitize=undefined "$@"\n' "$zig" > "$work/mac-cc"
chmod +x "$work/mac-link" "$work/mac-cc"

build() {
	local name=$1 target=$2 file=pi-speech
	rustup target add "$target" > /dev/null 2>&1
	case $name in
		darwin-*)
			local key=${target//-/_}
			env "CC_$key=$work/mac-cc" "AR_$key=ar" ZIG_TARGET="${target%%-*}-macos" CRATE_CC_NO_DEFAULTS=1 SDKROOT="$work/mac" \
				"CARGO_TARGET_$(tr a-z A-Z <<< "$key")_LINKER=$work/mac-link" cargo build --release --locked --target "$target" -p pi-speech
			;;
		*) CARGO_ZIGBUILD_ZIG_PATH=$zig cargo zigbuild --release --locked --target "$target" -p pi-speech ;;
	esac
	[[ $name == windows-* ]] && file=pi-speech.exe
	install -m 755 "$target_dir/$target/release/$file" "$out/pi-speech-$name${file#pi-speech}"
}

declare -A targets=(
	[linux-x64]=x86_64-unknown-linux-musl [linux-arm64]=aarch64-unknown-linux-musl
	[darwin-arm64]=aarch64-apple-darwin [darwin-x64]=x86_64-apple-darwin
	[windows-x64]=x86_64-pc-windows-gnu [windows-arm64]=aarch64-pc-windows-gnullvm
)
if [ $# = 0 ]; then set -- "${!targets[@]}"; fi
for name in "$@"; do build "$name" "${targets[$name]}"; done
ls -l "$out"
