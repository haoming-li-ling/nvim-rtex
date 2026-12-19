local M = {}
local api, fn = vim.api, vim.fn
local root = fn.fnamemodify(debug.getinfo(1, "S").source:sub(2), ":p:h:h:h")
local ns = api.nvim_create_namespace("rtex")
local config = { node = "node", open = "auto", debounce_ms = 25, dark_mode = false }
local session
local attached = {}

function M.setup(opts)
	config = vim.tbl_extend("force", config, opts or {})
end

local function notify(msg, level)
	vim.notify("RTeX · " .. msg, level)
end

local function send(s, msg)
	if session == s then
		fn.chansend(s.job, vim.json.encode(msg) .. "\n")
	end
end

local function path_for(s, buf)
	if not api.nvim_buf_is_loaded(buf) or vim.bo[buf].buftype ~= "" then
		return
	end
	local file = api.nvim_buf_get_name(buf)
	if vim.startswith(file, s.dir) and file:match("%.tex$") then
		return file:sub(#s.dir + 1)
	end
end

local function flush(s, buf)
	local path = path_for(s, buf)
	if not path then
		return
	end
	local tick = api.nvim_buf_get_changedtick(buf)
	if s.ticks[buf] ~= tick or s.paths[buf] ~= path then
		s.paths[buf] = path
		local lines = api.nvim_buf_get_lines(buf, 0, -1, false)
		local text = table.concat(lines, "\n") .. (vim.bo[buf].endofline and "\n" or "")
		send(s, { type = "document", path = path, text = text })
		s.ticks[buf] = tick
	end
	return path
end

local function cursor(s, force)
	local buf = api.nvim_get_current_buf()
	local path = flush(s, buf)
	if not path then
		return
	end
	local pos = api.nvim_win_get_cursor(0)
	local byte = api.nvim_buf_get_offset(buf, pos[1] - 1) + pos[2]
	send(s, { type = "cursor", path = path, byte = byte, force = force })
end

local function watch(s, buf)
	if not flush(s, buf) or attached[buf] then
		return
	end
	attached[buf] = api.nvim_buf_attach(buf, false, {
		on_bytes = function(_, b)
			local current = session
			if not current or not current.ticks[b] then
				attached[b] = nil
				return true
			end
			if current.pending[b] then
				return
			end
			current.pending[b] = true
			vim.defer_fn(function()
				if session ~= current then
					return
				end
				current.pending[b] = nil
				if api.nvim_get_current_buf() == b then
					cursor(current, false)
				else
					flush(current, b)
				end
			end, config.debounce_ms)
		end,
		on_detach = function(_, b)
			attached[b] = nil
			if session then
				session.ticks[b] = nil
			end
		end,
	})
end

local function diagnostics(s, items)
	if #items == 0 and not s.has_diagnostics then
		return
	end
	s.has_diagnostics = #items > 0
	vim.diagnostic.reset(ns)
	local groups = {}
	for _, d in ipairs(items) do
		local file = type(d.file) == "string" and d.file or s.main
		local name = vim.fs.normalize(file:sub(1, 1) == "/" and file or s.dir .. file)
		local buf = fn.bufnr(name)
		if buf < 0 or not path_for(s, buf) then
			buf = fn.bufnr(s.main)
		end
		if buf >= 0 and api.nvim_buf_is_loaded(buf) then
			groups[buf] = groups[buf] or {}
			table.insert(groups[buf], {
				lnum = math.max(0, math.min((tonumber(d.line) or 1) - 1, api.nvim_buf_line_count(buf) - 1)),
				col = 0,
				message = d.message,
				source = "rtex",
				severity = ({ error = 1, warning = 2 })[d.severity] or 3,
			})
		end
	end
	for buf, list in pairs(groups) do
		vim.diagnostic.set(ns, buf, list)
	end
end

local function open(url)
	if type(config.open) == "function" then
		return config.open(url)
	end
	if config.open == false then
		return notify(url)
	end
	local function browser()
		local _, err = vim.ui.open(url)
		if err then
			notify(err .. " " .. url, vim.log.levels.WARN)
		end
	end

	local opener = config.open
	if opener == "auto" then
		if (vim.env.REX_BLOCK or "") ~= "" then
			opener = "rexweb"
		elseif (vim.env.CMUX_WORKSPACE_ID or "") ~= "" then
			opener = "cmux"
		end
	end
	local function launch(cmd)
		if fn.executable(cmd[1]) ~= 1 then
			return browser()
		end
		vim.system(
			cmd,
			{},
			vim.schedule_wrap(function(result)
				if result.code ~= 0 and session and session.url == url then
					browser()
				end
			end)
		)
	end
	if opener == "cmux" then
		return launch({ "cmux", "browser", "open", url })
	end
	if opener ~= "rexweb" or fn.executable("rexweb") ~= 1 then
		return browser()
	end

	local block = vim.env.REX_BLOCK
	if not block or block == "" or (vim.env.REX_SESSION or "") ~= "" then
		return launch({ "rexweb", "open", "--focus=false", "--no-wait", url })
	end

	-- Rex 1.0.1 omits REX_SESSION in new splits. RexWeb 0.2.0's pane
	-- requires it, so pass the editor's session explicitly to the child.
	local pane = vim.fs.dirname(fn.resolve(fn.exepath("rexweb"))) .. "/rexweb-pane"
	if fn.executable("rex") ~= 1 or fn.executable(pane) ~= 1 then
		return launch({ "rexweb", "open", "--focus=false", "--no-wait", url })
	end
	vim.system(
		{ "rex", "block", "inspect", block, "--json" },
		{ text = true },
		vim.schedule_wrap(function(result)
			if not session or session.url ~= url then
				return
			end
			local ok, info = pcall(vim.json.decode, result.stdout or "")
			if result.code ~= 0 or not ok or type(info) ~= "table" or type(info.session_id) ~= "string" then
				return browser()
			end
			launch({
				"rex",
				"split",
				"-s",
				info.session_id,
				"-b",
				block,
				"--split=right",
				"--focus=false",
				"--shell=none",
				"--label",
				"browser",
				"--",
				"env",
				"REX_SESSION=" .. info.session_id,
				"REXWEB_FOCUS=false",
				pane,
				url,
			})
		end)
	)
end

local function receive(s, msg)
	if msg.type == "ready" then
		s.url = msg.url
		open(s.url)
	elseif msg.type == "diagnostics" then
		diagnostics(s, msg.items)
	elseif msg.type == "jump" then
		local file = vim.fs.normalize(s.dir .. msg.path)
		if not vim.startswith(file, s.dir) or not file:match("%.tex$") then
			return
		end
		local buf = fn.bufadd(file)
		if not api.nvim_buf_is_loaded(buf) then
			fn.bufload(buf)
		end
		if path_for(s, buf) ~= msg.path then
			return
		end
		if api.nvim_win_is_valid(s.win) then
			api.nvim_set_current_win(s.win)
		end
		if api.nvim_get_current_buf() ~= buf then
			vim.cmd("hide buffer " .. buf)
		end
		local row = math.max(1, fn.byte2line(msg.byte + 1))
		api.nvim_win_set_cursor(0, { row, math.max(0, msg.byte - api.nvim_buf_get_offset(buf, row - 1)) })
		vim.cmd("normal! zv")
	elseif msg.type == "export" then
		M.export()
	else
		notify(msg.message, msg.type == "error" and vim.log.levels.ERROR or vim.log.levels.INFO)
	end
end

function M.stop()
	local s = session
	if not s then
		return
	end
	session = nil
	api.nvim_del_augroup_by_id(s.group)
	vim.diagnostic.reset(ns)
	pcall(fn.chanclose, s.job, "stdin")
end

local function main_file(arg)
	if arg and arg ~= "" then
		return vim.fs.normalize(fn.fnamemodify(arg, ":p"))
	end
	local file = api.nvim_buf_get_name(0)
	for _, line in ipairs(api.nvim_buf_get_lines(0, 0, 20, false)) do
		local rel = line:match("^%s*%%%s*![Tt][Ee][Xx]%s+[Rr][Oo][Oo][Tt]%s*=%s*(.-)%s*$")
		if rel then
			return vim.fs.normalize(rel:sub(1, 1) == "/" and rel or vim.fs.dirname(file) .. "/" .. rel)
		end
	end
	return file
end

function M.start(arg)
	local main = main_file(arg)
	local server = root .. "/dist/server.cjs"
	local rtex = config.rtex or (fn.executable(root .. "/bin/rtex") == 1 and root .. "/bin/rtex" or "rtex")
	if rtex:find("/") then
		rtex = fn.fnamemodify(rtex, ":p")
	end
	if fn.filereadable(main) ~= 1 or not main:match("%.tex$") then
		return notify("Choose an existing main .tex file", vim.log.levels.ERROR)
	end
	if fn.filereadable(server) ~= 1 then
		return notify("Run npm ci && npm run build in " .. root, vim.log.levels.ERROR)
	end
	for _, cmd in ipairs({ config.node, rtex }) do
		if fn.executable(cmd) ~= 1 then
			return notify("Executable missing: " .. cmd, vim.log.levels.ERROR)
		end
	end
	if session and session.main == main then
		if session.url then
			open(session.url)
		end
		return
	end
	M.stop()
	local s = {
		main = main,
		dir = vim.fs.dirname(main) .. "/",
		ticks = {},
		paths = {},
		pending = {},
		win = api.nvim_get_current_win(),
	}
	local partial = ""
	s.job = fn.jobstart({ config.node, server, rtex, main, config.dark_mode and "dark" or "light" }, {
		on_stdout = function(_, lines)
			if session ~= s then
				return
			end
			lines[1] = partial .. lines[1]
			partial = table.remove(lines)
			for _, line in ipairs(lines) do
				if line ~= "" then
					receive(s, vim.json.decode(line))
				end
			end
		end,
		on_stderr = function(_, lines)
			if session == s and #lines > 1 then
				notify(table.concat(lines, "\n"), vim.log.levels.ERROR)
			end
		end,
		on_exit = function(_, code)
			if session == s then
				M.stop()
				if code ~= 0 then
					notify("Preview stopped (exit " .. code .. ")", vim.log.levels.ERROR)
				end
			end
		end,
	})
	if s.job <= 0 then
		return notify("Could not start Node", vim.log.levels.ERROR)
	end
	session = s
	s.group = api.nvim_create_augroup("RtexSession", { clear = true })
	for _, b in ipairs(api.nvim_list_bufs()) do
		watch(s, b)
	end
	api.nvim_create_autocmd({ "BufEnter", "BufReadPost", "BufWritePost" }, {
		group = s.group,
		pattern = "*.tex",
		callback = function(ev)
			watch(s, ev.buf)
		end,
	})
	api.nvim_create_autocmd("BufUnload", {
		group = s.group,
		pattern = "*.tex",
		callback = function(ev)
			local path = s.paths[ev.buf]
			if path then
				s.paths[ev.buf] = nil
				send(s, { type = "unload", path = path })
				s.ticks[ev.buf] = nil
			end
		end,
	})
	api.nvim_create_autocmd({ "CursorMoved", "CursorMovedI" }, {
		group = s.group,
		pattern = "*.tex",
		callback = function(ev)
			if path_for(s, ev.buf) and not s.pending[ev.buf] then
				s.win = api.nvim_get_current_win()
				cursor(s, false)
			end
		end,
	})
	api.nvim_create_autocmd("VimLeavePre", { group = s.group, callback = M.stop })
	cursor(s, false)
end

function M.toggle()
	if session then
		M.stop()
	else
		M.start()
	end
end

function M.sync()
	if session then
		cursor(session, true)
	else
		notify("Start a preview with :RtexStart")
	end
end

function M.export(out)
	if not session then
		return notify("Start a preview with :RtexStart")
	end
	if not out or out == "" then
		out = fn.fnamemodify(session.main, ":r") .. ".pdf"
	end
	if not out:lower():match("%.pdf$") then
		return notify("Choose a .pdf output", vim.log.levels.ERROR)
	end
	for b in pairs(session.ticks) do
		flush(session, b)
	end
	send(session, { type = "export", out = out })
end

function M.url()
	return session and session.url
end

return M
