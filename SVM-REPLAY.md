# Anchor 1.2.2+svm-replay

Generate historical Anchor tests that run against isolated Surfpool validators at a chosen point in Solana mainnet history.

## Install the CLI

Install [Surfpool with SVM Replay](https://github.com/xternet/surfpool/releases/tag/v1.10.0-svm-replay) and [SVM Replay 0.3.1](https://github.com/xternet/svm-replay/releases/tag/v0.3.1). You also need Rust, the Solana CLI, Node.js and Yarn.

Download the archive for your platform and `SHA256SUMS` from [the fork release](https://github.com/xternet/anchor/releases/tag/v1.2.2-svm-replay) into an empty directory. Linux x86-64 uses `linux-amd64`. Apple silicon uses `darwin-arm64`. Run these commands in that directory.

```sh
(
  set -eu
  case "$(uname -s)-$(uname -m)" in
    Linux-x86_64) platform=linux-amd64 ;;
    Darwin-arm64) platform=darwin-arm64 ;;
    *) echo "Unsupported platform" >&2; exit 1 ;;
  esac
  file=anchor-1.2.2-svm-replay-$platform.tar.gz
  grep -F "  $file" SHA256SUMS | shasum -a 256 -c -
  tar -xzf "$file" bin/anchor
  mkdir -p "$HOME/.local/bin"
  install -m 755 bin/anchor "$HOME/.local/bin/anchor"
)
export PATH="$HOME/.local/bin:$PATH"
```

This replaces any existing `~/.local/bin/anchor`. Use `command -v anchor` to check which executable your shell selects.

## Try it

Use a disposable test wallet. A signature made with a mainnet wallet can be valid on mainnet. The keyless TxLab provider has fair-use limits.

```sh
anchor init --help | grep -- --historical
anchor init my-project --test-template mocha --historical
cd my-project
anchor build --arch v0
anchor test --skip-build --skip-deploy
```

Read the generated `HISTORICAL.md` before changing the target. The example skips program deployment. Configured account and genesis fixtures still load. To use the keyless provider, set `provider = "txlab"` under `[historical]` in `Anchor.toml`.

## Source

The binaries come from [commit dee6faa6b7](https://github.com/xternet/anchor/commit/dee6faa6b7eb8a71fe1c894182290138cfddf824). The release tag adds this guide and the README. Related upstream changes are [#5218](https://github.com/otter-sec/anchor/pull/5218), [#5221](https://github.com/otter-sec/anchor/pull/5221), [#5222](https://github.com/otter-sec/anchor/pull/5222). The archive includes the upstream license and a NOTICE with the exact base commit.
