-- rielj.markdown
--
-- Glue for reading markdown. Two ways to read, each one key away
-- (bound in after/ftplugin/markdown.lua):
--
--   <leader>mm  Reading mode, in the buffer. render-markdown renders in every
--               mode and stops revealing raw syntax on the cursor line, and
--               local images are drawn inline with image.nvim. Toggle again to
--               go back to editing.
--   <leader>mp  Reader, outside the buffer. Opens the file in `ink --watch` in
--               a tmux popup (kitty images, Mermaid, table of contents,
--               search). ink re-renders on every save. Install it with
--               `cargo install ink-md --locked`.
--
-- render-markdown and image.nvim do the parsing and drawing; this module only
-- decides when and where.

local M = {}

local IMAGE_NAMESPACE = "rielj.markdown"

--- render-markdown settings that turn a buffer into a reading view.
--- `list` is off so trailing-space and tab markers don't show between words.
local READING_CONFIG = {
  enabled = true,
  render_modes = true,
  anti_conceal = { enabled = false },
  win_options = { list = { default = vim.go.list, rendered = false } },
}

---@class rielj.markdown.Reading
---@field group integer  autocmd group that keeps the images in sync
---@field timer uv.uv_timer_t

---@type table<integer, rielj.markdown.Reading>
local reading = {}

---@param msg string
---@param level? integer
local function notify(msg, level)
  vim.notify(msg, level or vim.log.levels.INFO, { title = "Markdown" })
end

--- Rebuild render-markdown's config for one buffer.
---
--- render-markdown builds a buffer's config once, the first time it renders
--- the buffer, and caches it together with the modes it renders in. Passing
--- `config` to `render()` only applies while no cached config exists, so the
--- cache entry is dropped first.
---@param buf integer
---@param config? table  extra render-markdown settings; nil restores the defaults
local function rerender(buf, config)
  require("render-markdown.state").cache[buf] = nil
  require("render-markdown").render({ buf = buf, config = config })
end

---@class rielj.markdown.ImageLink
---@field row integer  0-based
---@field col integer  0-based
---@field url string

--- Every `![alt](url)` in the buffer, via the markdown_inline parser, so links
--- inside code blocks and inline code are skipped.
---@param buf integer
---@return rielj.markdown.ImageLink[]
function M.image_links(buf)
  local ok, parser = pcall(vim.treesitter.get_parser, buf, "markdown")
  if not ok or not parser then
    return {}
  end
  parser:parse(true)
  local query = vim.treesitter.query.parse("markdown_inline", "(image (link_destination) @url) @image")
  local links = {}
  parser:for_each_tree(function(tree, ltree)
    if ltree:lang() ~= "markdown_inline" then
      return
    end
    for _, match in query:iter_matches(tree:root(), buf, 0, -1) do
      local link = {}
      for id, nodes in pairs(match) do
        local node = nodes[#nodes]
        if query.captures[id] == "image" then
          link.row, link.col = node:range()
        else
          link.url = vim.treesitter.get_node_text(node, buf)
        end
      end
      if link.url then
        table.insert(links, link)
      end
    end
  end)
  table.sort(links, function(a, b)
    return a.row < b.row
  end)
  return links
end

--- Absolute path of a local image link, or nil for remote, inline-data and
--- missing images. Remote images stay off, like ink's default, so opening a
--- file never fetches anything.
---@param buf integer
---@param url string
---@return string?
function M.resolve_image(buf, url)
  url = url:gsub("^<(.*)>$", "%1")
  if url:match("^%a[%w+.-]*:") then
    return nil
  end
  url = url:gsub("[?#].*$", ""):gsub("%%(%x%x)", function(hex)
    return string.char(tonumber(hex, 16))
  end)
  local path = vim.fs.normalize(url)
  if not vim.startswith(path, "/") then
    local dir = vim.fs.dirname(vim.api.nvim_buf_get_name(buf))
    path = vim.fs.normalize(vim.fs.joinpath(dir, path))
  end
  if vim.uv.fs_stat(path) then
    return path
  end
  return nil
end

---@param buf integer
local function clear_images(buf)
  local ok, image = pcall(require, "image")
  if not ok then
    return
  end
  for _, img in ipairs(image.get_images({ buffer = buf, namespace = IMAGE_NAMESPACE })) do
    img:clear()
  end
end

--- Draw every local image of `buf` below its link in the windows showing it.
--- image.nvim redraws them on scroll and resize.
---@param buf integer
local function draw_images(buf)
  if not reading[buf] or not vim.api.nvim_buf_is_valid(buf) then
    return
  end
  clear_images(buf)
  local image = require("image")
  for _, win in ipairs(vim.fn.win_findbuf(buf)) do
    for _, link in ipairs(M.image_links(buf)) do
      local path = M.resolve_image(buf, link.url)
      if path then
        local ok, img = pcall(image.from_file, path, {
          id = ("%s:%d:%d:%d:%s"):format(IMAGE_NAMESPACE, win, buf, link.row, path),
          window = win,
          buffer = buf,
          with_virtual_padding = true,
          namespace = IMAGE_NAMESPACE,
        })
        if ok and img then
          img:render({ x = link.col, y = link.row })
        end
      end
    end
  end
end

---@param buf integer
---@return boolean
function M.is_reading(buf)
  return reading[buf] ~= nil
end

---@param buf integer
local function start_reading(buf)
  local timer = assert(vim.uv.new_timer())
  local group = vim.api.nvim_create_augroup(("rielj.markdown.reading.%d"):format(buf), { clear = true })
  reading[buf] = { group = group, timer = timer }

  -- Edits move links around; redraw shortly after the typing stops.
  local function schedule_draw()
    timer:stop()
    timer:start(
      150,
      0,
      vim.schedule_wrap(function()
        draw_images(buf)
      end)
    )
  end
  vim.api.nvim_create_autocmd({ "BufWinEnter", "TextChanged", "InsertLeave", "BufWritePost" }, {
    group = group,
    buffer = buf,
    callback = schedule_draw,
  })
  vim.api.nvim_create_autocmd("BufWipeout", {
    group = group,
    buffer = buf,
    callback = function()
      M.stop_reading(buf)
    end,
  })

  rerender(buf, READING_CONFIG)
  draw_images(buf)
end

---@param buf integer
function M.stop_reading(buf)
  local state = reading[buf]
  if not state then
    return
  end
  reading[buf] = nil
  state.timer:stop()
  state.timer:close()
  pcall(vim.api.nvim_del_augroup_by_id, state.group)
  clear_images(buf)
  if vim.api.nvim_buf_is_valid(buf) then
    -- render-markdown only resets options in the current config, and the
    -- default config has no `list`, so put it back by hand.
    for _, win in ipairs(vim.fn.win_findbuf(buf)) do
      vim.wo[win][0].list = vim.go.list
    end
    rerender(buf)
  end
end

---@param buf? integer
function M.toggle_reading(buf)
  buf = buf or vim.api.nvim_get_current_buf()
  if reading[buf] then
    M.stop_reading(buf)
    notify("Reading mode off")
  else
    start_reading(buf)
    notify("Reading mode on")
  end
end

--- Open the buffer's file in ink. Inside tmux it is a popup over the whole
--- client, so kitty images pass through; elsewhere a floating terminal.
---@param buf? integer
function M.open_reader(buf)
  buf = buf or vim.api.nvim_get_current_buf()
  local file = vim.api.nvim_buf_get_name(buf)
  if file == "" then
    notify("Save the buffer to a file first", vim.log.levels.WARN)
    return
  end
  if vim.fn.executable("ink") == 0 then
    notify("ink is not installed: cargo install ink-md --locked", vim.log.levels.ERROR)
    return
  end
  -- ink reads the file from disk.
  if vim.bo[buf].modified then
    vim.api.nvim_buf_call(buf, function()
      vim.cmd("silent update")
    end)
  end

  local cmd = { "ink", "--watch", "--theme", "terminal", file }
  if vim.env.TMUX then
    local popup = {
      "tmux",
      "display-popup",
      "-E",
      "-w",
      "90%",
      "-h",
      "90%",
      "-d",
      vim.fs.dirname(file),
      "-T",
      " " .. vim.fs.basename(file) .. " ",
      "--",
    }
    vim.system(vim.list_extend(popup, cmd))
    return
  end

  local width = math.floor(vim.o.columns * 0.9)
  local height = math.floor(vim.o.lines * 0.9)
  local float = vim.api.nvim_create_buf(false, true)
  vim.api.nvim_open_win(float, true, {
    relative = "editor",
    width = width,
    height = height,
    col = math.floor((vim.o.columns - width) / 2),
    row = math.floor((vim.o.lines - height) / 2),
    border = "rounded",
    title = " " .. vim.fs.basename(file) .. " ",
  })
  vim.fn.jobstart(cmd, {
    term = true,
    on_exit = function()
      if vim.api.nvim_buf_is_valid(float) then
        vim.api.nvim_buf_delete(float, { force = true })
      end
    end,
  })
  vim.cmd.startinsert()
end

return M
