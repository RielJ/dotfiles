-- LSP hover and signature floats are markdown too; only map real files.
if vim.bo.buftype ~= "" then
  return
end

local buf = vim.api.nvim_get_current_buf()
local bufmap = require("rielj.keymap").bufmap
local markdown = require("rielj.markdown")

bufmap(buf, "n", "<leader>mm", function()
  markdown.toggle_reading(buf)
end, { desc = "Markdown: toggle reading mode" })

bufmap(buf, "n", "<leader>mp", function()
  markdown.open_reader(buf)
end, { desc = "Markdown: open in ink (tmux popup)" })
