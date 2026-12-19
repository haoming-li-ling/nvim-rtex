if vim.g.loaded_rtex then
	return
end
vim.g.loaded_rtex = true

for _, name in ipairs({ "Start", "Stop", "Toggle", "Sync", "Export" }) do
	local file = name == "Start" or name == "Export"
	vim.api.nvim_create_user_command("Rtex" .. name, function(opts)
		require("rtex")[name:lower()](opts.args)
	end, { nargs = file and "?" or 0, complete = file and "file" or nil })
end
