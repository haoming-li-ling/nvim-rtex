# nvim-rtex

Live LuaLaTeX preview for Neovim. Edit a TeX buffer and see the result in a browser, RexWeb pane, or cmux pane. Double-click a word in the preview to jump back to its source.

## Quick start

Use Neovim 0.10+, Node.js 22+, npm, TeX Live with LuaLaTeX and kpsewhich, and [RTeX](https://github.com/HenryXiaoYang/realtime-tex). Run `rtex doctor` to verify the engine and support files. This integration was tested with RTeX 0.0.11.

From the plugin directory, build once and try a trusted document:

```sh
npm ci
npm run build
nvim --clean --cmd "set runtimepath^=$PWD" /path/to/main.tex
```

Run `:RtexStart`. The main file must already exist on disk. Changes after that can stay unsaved. The plugin starts only on request and leaves VimTeX mappings and configuration alone.

## vim.pack

For the local directory built above, add this to your Neovim startup configuration alongside your `vim.pack` plugins. It uses the build and any local RTeX binary directly.

```lua
vim.opt.runtimepath:prepend(vim.fn.expand("~/repos/nvim-rtex"))
require("rtex").setup({ open = "auto", debounce_ms = 25 })
```

For a Git-managed install with Neovim 0.12+, use the following **instead**. Register the build hook before `vim.pack.add` so it runs on the first install as well as updates.

```lua
vim.api.nvim_create_autocmd("PackChanged", {
  group = vim.api.nvim_create_augroup("RtexBuild", { clear = true }),
  callback = function(ev)
    local data = ev.data
    if data.spec.name ~= "nvim-rtex" then return end
    if data.kind ~= "install" and data.kind ~= "update" then return end
    for _, cmd in ipairs({ { "npm", "ci" }, { "npm", "run", "build" } }) do
      local result = vim.system(cmd, { cwd = data.path, text = true }):wait()
      assert(result.code == 0, result.stderr .. result.stdout)
    end
  end,
})

vim.pack.add({ "https://github.com/haoming-li-ling/nvim-rtex" })
require("rtex").setup({ open = "auto", debounce_ms = 25 })
```

The Git install builds the preview in a separate directory. Put `rtex` on PATH or set `rtex = vim.fn.expand("~/repos/nvim-rtex/bin/rtex")` in `setup` to reuse the local engine.

## lazy.nvim

For a local checkout:

```lua
{
  dir = vim.fn.expand("~/repos/nvim-rtex"),
  name = "nvim-rtex",
  main = "rtex",
  cmd = { "RtexStart", "RtexStop", "RtexToggle", "RtexSync", "RtexExport" },
  build = "npm ci && npm run build",
  opts = { open = "auto", debounce_ms = 25 },
}
```

## Configuration

For other plugin managers, put the directory on your runtime path before plugin loading. Configuration is optional.

```lua
require("rtex").setup({
  dark_mode = false,
  node = "node",
  -- rtex = "/absolute/path/to/rtex",
  open = "auto",
  debounce_ms = 25,
})
```

Click the **moon** in the preview toolbar to toggle dark mode. The setting applies to all tabs for that session and survives reloads. Set `dark_mode = true` in `require("rtex").setup` to start every session in dark mode. The display filter affects figures and photos too. Exported PDFs keep their original colors.

The default engine is the executable in this checkout's `bin/rtex` if present, then `rtex` on PATH. To install locally, unpack a matching RTeX release with both `bin/rtex` and `share/rtex/tex/` under the plugin directory. Local binaries and build products are ignored by Git.

With `open = "auto"`, the plugin uses [RexWeb](https://github.com/acoyfellow/rexweb) inside Rex (`REX_BLOCK`) and `cmux browser open` inside cmux. RexWeb opens a split to the right of the Neovim pane and leaves keyboard focus in the editor. Make sure `rexweb` and `rex` are on Neovim's PATH. If the pane opener is unavailable or fails, the plugin falls back to `vim.ui.open`.

Set `open` to `"rexweb"`, `"browser"`, `"cmux"`, `false` (print the URL), or a Lua function taking the URL. `require("rtex").url()` returns the active URL once the server is listening.

## Commands

| Command | Behavior |
| --- | --- |
| `:RtexStart [main.tex]` | Start a session or reopen its preview. An explicit main path is relative to Neovim's working directory. |
| `:RtexStop` | Stop the bridge and engine, clear RTeX diagnostics, and disconnect viewers. |
| `:RtexToggle` | Start or stop the session. |
| `:RtexSync` | Reveal the cursor even when automatic following is off. |
| `:RtexExport [file.pdf]` | Compile the current buffers to PDF. Defaults to the main file's stem. Relative outputs resolve beside the main file. Existing PDFs are overwritten. |

Use the toolbar to zoom, follow the cursor, request a full compile, or export. Closing a tab leaves the session running. Starting another main file replaces the current session.

## Scope and troubleshooting

- For included chapters, use `% !TeX root = ../main.tex` in the first 20 lines or pass the main file explicitly. The main file's directory is the project root. Loaded UTF-8 `.tex` buffers under that directory are synchronized, including hidden buffers. Inverse search covers the main file and chapters opened during the session. For generated text and macros it can be approximate.
- In single-column prose, adding a paragraph or wrapping onto more lines temporarily pushes the content below it down. A sheet can grow while you type. The next full layout restores the paper size and settles page breaks, floats, and spacing. Multi-column pages and complex layouts may still overlap until that pass finishes. PDF export always uses the full layout.
- Edits are coalesced for 25 ms by default. RTeX computes the changed byte range from each buffer snapshot. Eligible paragraphs redraw independently. Preamble edits, complex graphics and pagination can require a background pass. The renderer uses PDF.js for pages that need it. XeLaTeX-only documents require changes to compile with LuaLaTeX.
- Use trusted projects only. TeX runs with your user permissions. Each session listens on a random loopback port and uses a private URL and same-origin WebSocket checks. Keep the URL private. The browser receives display lists, fonts, images and layout PDFs.
- If an external file changes, use **Recompile** or restart the session. If startup fails, check `:messages`, `rtex doctor`, and the executable paths visible inside Neovim.

## Development

The Lua client communicates with `server.ts` using newline-delimited JSON. The bridge runs `rtex serve`, maintains page and paragraph state for reconnecting clients, and sends MessagePack frames to the browser. `sync.ts` maps UTF-8 offsets to typeset glyphs and back.

`npm test` type-checks, builds, and runs a headless Neovim integration test with a real engine and `pdftotext`. The optional `node tests/browser.cjs` test requires Playwright with Chromium, TikZ, and either a local `bin/rtex` or the `RTEX` environment variable pointing to the executable.

The renderer, stylesheet and supporting modules in `upstream/` are adapted from [Henry Yang's realtime-tex-vsc-plugin](https://github.com/HenryXiaoYang/realtime-tex-vsc-plugin/tree/bc833e38dc617f92f10c7156cd136994bbc82799) under its [MIT license](upstream/LICENSE). The browser entry point uses WebSockets and session storage in place of the VS Code host API.
