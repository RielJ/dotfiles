-- rielj.nvim-sessions
--
-- List the other running Neovim instances (idle time, tmux window, directory,
-- unsaved buffers) in a Telescope picker and close the selected ones.
--
-- Every instance listens on a socket under the run directory's parent
-- ($TMPDIR/nvim.<user>/*/nvim.<pid>.0). Each one is probed in a separate
-- `nvim --server … --remote-expr` process with a timeout, so a stuck or
-- prompt-blocked instance cannot hang this one. The probe only reads state and
-- runs inside pcall, so it never leaves an error message in the other UI.
--
-- Idle time comes from `vim.g.rielj_last_active`, which `setup()` keeps
-- current in every instance. Instances started before this module existed fall
-- back to their tmux window's last activity.

local M = {}

local PROBE_TIMEOUT_MS = 2000

--- Lua run inside the remote instance. One line, double quotes only, because
--- it travels inside a single-quoted Vimscript string.
local PROBE = table.concat({
  "(function()",
  "  local ok, r = pcall(function()",
  "    local dirty = {}",
  "    for _, b in ipairs(vim.api.nvim_list_bufs()) do",
  '      if vim.bo[b].modified and vim.bo[b].buftype == "" then',
  "        dirty[#dirty + 1] = vim.api.nvim_buf_get_name(b)",
  "      end",
  "    end",
  "    return { cwd = vim.uv.cwd(), pane = vim.env.TMUX_PANE, active = vim.g.rielj_last_active,",
  "      file = vim.api.nvim_buf_get_name(0), dirty = dirty }",
  "  end)",
  "  return vim.json.encode(ok and r or { error = tostring(r) })",
  "end)()",
}, " ")

--- Quit only when nothing is unsaved (or `bang` is set). Scheduled so the RPC
--- reply goes out before the instance exits.
---@param cmd "qa"|"qa!"|"wqa"
local function quit_expr(cmd)
  local guard = cmd == "qa"
      and 'for _, b in ipairs(vim.api.nvim_list_bufs()) do if vim.bo[b].modified and vim.bo[b].buftype == "" then return "dirty" end end'
    or ""
  local lua =
    string.format('(function() %s vim.schedule(function() pcall(vim.cmd, "%s") end) return "ok" end)()', guard, cmd)
  return "luaeval('" .. lua .. "')"
end

---@class rielj.nvim-sessions.Instance
---@field pid integer
---@field sock string
---@field ok boolean          answered the probe in time
---@field cwd? string
---@field file? string
---@field dirty string[]
---@field idle? integer       seconds
---@field idle_guess boolean  idle came from tmux, not from Neovim itself
---@field tmux? string        "session:window-name"

---@return {pid: integer, sock: string}[]
local function find_sockets()
  local root = vim.fs.dirname(vim.fn.stdpath("run"))
  local self = vim.fn.getpid()
  local found = {}
  for _, sock in ipairs(vim.fn.glob(root .. "/*/nvim.*.0", false, true)) do
    local pid = tonumber(sock:match("nvim%.(%d+)%.0$"))
    -- kill(pid, 0) only checks the process exists; stale sockets are common.
    if pid and pid ~= self and vim.uv.kill(pid, 0) == 0 then
      found[#found + 1] = { pid = pid, sock = sock }
    end
  end
  return found
end

---@return table<string, {target: string, activity: integer}>
local function tmux_panes()
  local panes = {}
  if vim.fn.executable("tmux") == 0 then
    return panes
  end
  local res = vim
    .system({ "tmux", "list-panes", "-a", "-F", "#{pane_id}\t#S:#W\t#{window_activity}" }, { text = true })
    :wait(1000)
  for line in (res.stdout or ""):gmatch("[^\n]+") do
    local id, target, activity = line:match("^(%%%d+)\t(.-)\t(%d+)$")
    if id then
      panes[id] = { target = target, activity = tonumber(activity) }
    end
  end
  return panes
end

--- Probe every instance in parallel, then call `done` on the main loop.
---@param done fun(instances: rielj.nvim-sessions.Instance[])
function M.collect(done)
  local socks = find_sockets()
  local panes = tmux_panes()
  local now = os.time()
  local results, pending = {}, #socks
  if pending == 0 then
    return done({})
  end

  for i, s in ipairs(socks) do
    vim.system(
      { vim.v.progpath, "--server", s.sock, "--remote-expr", "luaeval('" .. PROBE .. "')" },
      { text = true, timeout = PROBE_TIMEOUT_MS },
      function(res)
        ---@type rielj.nvim-sessions.Instance
        local inst = { pid = s.pid, sock = s.sock, ok = false, dirty = {}, idle_guess = false }
        local ok, info = pcall(vim.json.decode, vim.trim(res.stdout or ""))
        if res.code == 0 and ok and type(info) == "table" and not info.error then
          inst.ok = true
          inst.cwd = info.cwd
          inst.file = info.file ~= "" and info.file or nil
          inst.dirty = vim.islist(info.dirty) and info.dirty or {}
          local pane = info.pane and panes[info.pane]
          inst.tmux = pane and pane.target or nil
          if type(info.active) == "number" then
            inst.idle = now - info.active
          elseif pane then
            inst.idle, inst.idle_guess = now - pane.activity, true
          end
        end
        results[i] = inst
        pending = pending - 1
        if pending == 0 then
          vim.schedule(function()
            table.sort(results, function(a, b)
              return (a.idle or math.huge) > (b.idle or math.huge)
            end)
            done(results)
          end)
        end
      end
    )
  end
end

---@param secs? integer
---@return string
local function fmt_idle(secs)
  if not secs then
    return "?"
  end
  for _, u in ipairs({ { 86400, "d" }, { 3600, "h" }, { 60, "m" } }) do
    if secs >= u[1] then
      return math.floor(secs / u[1]) .. u[2]
    end
  end
  return secs .. "s"
end

---@param path? string
local function short(path)
  return path and vim.fn.fnamemodify(path, ":~") or ""
end

---@param inst rielj.nvim-sessions.Instance
---@param cmd "qa"|"qa!"|"wqa"
---@param on_done fun(msg: string)
local function send_quit(inst, cmd, on_done)
  vim.system(
    { vim.v.progpath, "--server", inst.sock, "--remote-expr", quit_expr(cmd) },
    { text = true, timeout = PROBE_TIMEOUT_MS },
    function(res)
      local out = vim.trim(res.stdout or "")
      vim.schedule(function()
        on_done(out == "ok" and "closed" or out == "dirty" and "skipped (unsaved changes)" or "no answer")
      end)
    end
  )
end

--- Close the selected instances, asking first about unsaved or stuck ones.
---@param selected rielj.nvim-sessions.Instance[]
local function close(selected)
  local lines = {}
  local function report(inst, msg)
    lines[#lines + 1] =
      string.format("%s (pid %d): %s", short(inst.cwd) ~= "" and short(inst.cwd) or "?", inst.pid, msg)
    if #lines == #selected then
      vim.notify(table.concat(lines, "\n"), vim.log.levels.INFO, { title = "Neovim sessions" })
    end
  end

  for _, inst in ipairs(selected) do
    if not inst.ok then
      local choice = vim.fn.confirm(
        string.format("pid %d does not answer. Send SIGTERM? Neovim keeps swap files for unsaved work.", inst.pid),
        "&Terminate\n&Skip",
        2
      )
      if choice == 1 then
        report(inst, vim.uv.kill(inst.pid, "sigterm") == 0 and "SIGTERM sent" or "kill failed")
      else
        report(inst, "skipped")
      end
    elseif #inst.dirty > 0 then
      local names = table.concat(vim.tbl_map(short, inst.dirty), "\n  ")
      local choice = vim.fn.confirm(
        string.format("%s has unsaved changes:\n  %s", short(inst.cwd), names),
        -- Hotkeys must differ: W / D / S. ("Save" and "Skip" both took S once.)
        "&Write all and quit\n&Discard and quit\n&Skip",
        3
      )
      if choice == 1 or choice == 2 then
        send_quit(inst, choice == 1 and "wqa" or "qa!", function(msg)
          report(inst, msg)
        end)
      else
        report(inst, "skipped")
      end
    else
      send_quit(inst, "qa", function(msg)
        report(inst, msg)
      end)
    end
  end
end

---@param instances rielj.nvim-sessions.Instance[]
local function pick(instances)
  if #instances == 0 then
    return vim.notify("No other Neovim instances running", vim.log.levels.INFO)
  end
  local pickers = require("telescope.pickers")
  local finders = require("telescope.finders")
  local conf = require("telescope.config").values
  local actions = require("telescope.actions")
  local action_state = require("telescope.actions.state")
  local displayer = require("telescope.pickers.entry_display").create({
    separator = "  ",
    items = { { width = 5 }, { width = 3 }, { width = 18 }, { width = 40 }, { remaining = true } },
  })

  local function display(entry)
    local inst = entry.value ---@type rielj.nvim-sessions.Instance
    local flag = not inst.ok and "!!" or #inst.dirty > 0 and ("+" .. #inst.dirty) or ""
    return displayer({
      { fmt_idle(inst.idle) .. (inst.idle_guess and "~" or ""), "Comment" },
      { flag, inst.ok and "DiagnosticWarn" or "DiagnosticError" },
      { inst.tmux or "-", "Identifier" },
      { inst.ok and short(inst.cwd) or ("pid " .. inst.pid .. " (not answering)"), "Directory" },
      { inst.file and vim.fn.fnamemodify(inst.file, ":t") or "", "Comment" },
    })
  end

  pickers
    .new({}, {
      prompt_title = "Neovim sessions  <Tab> select  <CR> close",
      finder = finders.new_table({
        results = instances,
        entry_maker = function(inst)
          return {
            value = inst,
            display = display,
            ordinal = table.concat({ inst.tmux or "", inst.cwd or "", inst.file or "", tostring(inst.pid) }, " "),
          }
        end,
      }),
      sorter = conf.generic_sorter({}),
      attach_mappings = function(bufnr)
        actions.select_default:replace(function()
          local picker = action_state.get_current_picker(bufnr)
          local selected = vim.tbl_map(function(e)
            return e.value
          end, picker:get_multi_selection())
          if #selected == 0 then
            local entry = action_state.get_selected_entry()
            selected = entry and { entry.value } or {}
          end
          actions.close(bufnr)
          if #selected > 0 then
            close(selected)
          end
        end)
        return true
      end,
    })
    :find()
end

function M.open()
  M.collect(pick)
end

function M.setup()
  -- Seconds-resolution activity stamp for other instances' pickers to read.
  local last = 0
  vim.api.nvim_create_autocmd(
    {
      "CursorMoved",
      "CursorMovedI",
      "InsertEnter",
      "TextChanged",
      "TextChangedI",
      "FocusGained",
      "CmdlineEnter",
      "BufEnter",
    },
    {
      group = vim.api.nvim_create_augroup("rielj.nvim-sessions", { clear = true }),
      callback = function()
        local now = os.time()
        if now ~= last then
          last = now
          vim.g.rielj_last_active = now
        end
      end,
    }
  )
  vim.g.rielj_last_active = os.time()

  vim.api.nvim_create_user_command("NvimSessions", M.open, { desc = "List and close other Neovim instances" })
end

return M
