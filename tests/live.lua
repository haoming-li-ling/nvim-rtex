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
