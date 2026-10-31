# macos-computer-use

This package contains the signed native macOS app, MCP server, gateway, browser host and `mcu` CLI.
The installed runtime needs no Node, Bun or Swift runtime. npm/npx is an optional download channel.

Install the enclosed app to a durable location before registering clients or browsers:

```sh
npx -y macos-computer-use install
~/.local/bin/mcu setup
~/.local/bin/mcu doctor
~/.local/bin/mcu install-client claude
~/.local/bin/mcu install-skill
```

The installer verifies the worker and Scripts signatures, preserves their privacy identities,
refuses a busy worker, and retains one complete predecessor for `mcu rollback`. Only the user
grants macOS permissions. Configurations never point into a deletable npx cache.

Requires macOS 14.2 or later. The DMG and Homebrew cask provide the same native application.
