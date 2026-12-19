vim.opt.runtimepath:prepend(vim.fn.getcwd())
vim.cmd("runtime plugin/rtex.lua")
local dir = vim.fn.tempname()
vim.fn.mkdir(dir, "p")
local main = dir .. "/paper.tex"
vim.fn.writefile({
	"\\documentclass{article}",
	"\\begin{document}",
	"Hello world.",
	"",
	"Second paragraph.",
	"\\end{document}",
}, main)
vim.cmd.edit(main)
local rtex = require("rtex")
rtex.setup({ open = false })
local messages = {}
vim.notify = function(msg)
	print(msg)
	table.insert(messages, msg)
end
vim.cmd.RtexStart()
assert(vim.wait(5000, rtex.url), "No preview URL")
local function probe(mode)
	local job = vim.system({ "node", "tests/probe.cjs", rtex.url(), mode }, { text = true })
	local result = job:wait(30000)
	print(result.stdout)
	assert(result.code == 0, result.stderr)
end
vim.api.nvim_win_set_cursor(0, { 3, 3 })
vim.cmd.RtexSync()
probe("layout")
vim.api.nvim_buf_set_lines(0, 2, 3, false, { "Café unsaved world." })
vim.api.nvim_win_set_cursor(0, { 3, 9 })
vim.cmd.RtexSync()
probe("edit")
assert(
	vim.wait(3000, function()
		return vim.fn.line(".") == 5
	end),
	"inverse jump"
)
vim.cmd.RtexExport()
assert(
	vim.wait(30000, function()
		return table.concat(messages):find("PDF Ok")
	end),
	"export"
)
assert(vim.fn.system({ "pdftotext", dir .. "/paper.pdf", "-" }):find("unsaved"))
assert(vim.fn.readfile(main)[3] == "Hello world.")
vim.api.nvim_buf_set_lines(0, 2, 3, false, { "\\nonsenseMacro" })
assert(
	vim.wait(20000, function()
		return #vim.diagnostic.get(0) > 0
	end),
	"diagnostics"
)
vim.cmd.RtexToggle()
assert(not rtex.url() and #vim.diagnostic.get(0) == 0)
print("OK")

-- A chapter can start the session by pointing at the root document.
local chapter = dir .. "/chapter.tex"
vim.fn.writefile({ "% !TeX root = paper.tex", "Original chapter." }, chapter)
vim.fn.writefile({ "\\documentclass{article}", "\\begin{document}", "\\input{chapter}", "\\end{document}" }, main)
vim.cmd("bwipeout!")
vim.cmd.edit(chapter)
vim.cmd.RtexToggle()
assert(vim.wait(5000, rtex.url))
vim.api.nvim_win_set_cursor(0, { 2, 3 })
vim.cmd.RtexSync()
probe("layout")
vim.api.nvim_buf_set_lines(0, 1, 2, false, { "Changed chapter." })
local function check_export(name, expected)
	vim.cmd("RtexExport " .. name .. ".pdf")
	assert(vim.wait(30000, function()
		return table.concat(messages):find(name .. ".pdf", 1, true)
	end))
	assert(vim.fn.system({ "pdftotext", dir .. "/" .. name .. ".pdf", "-" }):find(expected))
end
check_export("dirty", "Changed")
vim.cmd("bwipeout!")
check_export("restored", "Original")
vim.cmd.RtexStop()
print("Multi-file OK")

-- Exercise opener selection without creating real browser panes on the test host.
local original = { system = vim.system, open = vim.ui.open, executable = vim.fn.executable, exepath = vim.fn.exepath }
local block, session, workspace = vim.env.REX_BLOCK, vim.env.REX_SESSION, vim.env.CMUX_WORKSPACE_ID
vim.cmd.edit(chapter)
vim.cmd.RtexStart()
assert(vim.wait(5000, rtex.url))
local url = rtex.url()
local commands, fallback = {}, nil
vim.env.REX_BLOCK, vim.env.REX_SESSION, vim.env.CMUX_WORKSPACE_ID = "block:test", nil, "workspace"
vim.fn.executable = function()
	return 1
end
vim.fn.exepath = function()
	return "/test/rexweb"
end
vim.ui.open = function(target)
	fallback = target
end
vim.system = function(cmd, _, callback)
	table.insert(commands, cmd)
	if cmd[2] == "block" then
		callback({ code = 0, stdout = '{"session_id":"session:test"}' })
	else
		callback({ code = 0 })
	end
end
rtex.setup({ open = "auto" })
vim.cmd.RtexStart()
assert(vim.wait(1000, function()
	return #commands == 2
end))
assert(vim.deep_equal(commands[1], { "rex", "block", "inspect", "block:test", "--json" }))
local split = commands[2]
assert(split[2] == "split" and split[4] == "session:test" and split[6] == "block:test")
assert(vim.tbl_contains(split, "--focus=false") and vim.tbl_contains(split, "REX_SESSION=session:test"))
assert(split[#split - 1] == "/test/rexweb-pane" and split[#split] == url)
vim.env.REX_SESSION = "session:test"
vim.cmd.RtexStart()
assert(vim.deep_equal(commands[3], { "rexweb", "open", "--focus=false", "--no-wait", url }))
vim.env.REX_BLOCK, vim.env.REX_SESSION = nil, nil
vim.cmd.RtexStart()
assert(vim.deep_equal(commands[4], { "cmux", "browser", "open", url }))
assert(not fallback)
vim.env.CMUX_WORKSPACE_ID = nil
vim.cmd.RtexStart()
assert(fallback == url)
vim.env.REX_BLOCK, vim.env.REX_SESSION, vim.env.CMUX_WORKSPACE_ID = block, session, workspace
vim.system, vim.ui.open, vim.fn.executable, vim.fn.exepath =
	original.system, original.open, original.executable, original.exepath
vim.cmd.RtexStop()
print("Preview openers OK")
