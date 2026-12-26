// Printed by `patchrome completions zsh`. Session names and tab ids come from the running daemon as
// you type; with no daemon running they are left out, and completion never starts Chrome.
export const zshCompletionScript = `#compdef patchrome

_patchrome_profile_args() {
  local index=\${words[(i)--profile]}
  (( index < CURRENT )) && print -r -- --profile "\${words[index+1]}"
}

_patchrome_sessions() {
  local -a names
  names=(\${(f)"$(patchrome $(_patchrome_profile_args) sessions 2>/dev/null | awk '$0 != "no sessions" && $1 != "proxy:" {print $1}')"})
  (( \${#names} )) && _describe -t sessions 'session' names
}

_patchrome_tabs() {
  local -a ids
  patchrome $(_patchrome_profile_args) sessions >/dev/null 2>&1 || return
  ids=(\${(f)"$(patchrome $(_patchrome_profile_args) tabs 2>/dev/null | awk '$2 ~ /^t[0-9]+$/ {print $2 ":" $3}')"})
  (( \${#ids} )) && _describe -t tabs 'tab' ids
}

_patchrome() {
  local -a commands
  commands=(
    'open:new background tab, becomes current'
    'tabs:list your tabs'
    'switch:make a tab current'
    'close:close a tab'
    'adopt:personal profile, take one of your own tabs into this session'
    'release:hand an adopted tab back'
    'extension:install, update or check the extension for a personal profile'
    'config:set or unset the default profile'
    'goto:navigate the current tab'
    'reload:reload the current tab'
    'snapshot:accessibility tree with refs, of the page, the viewport or one element'
    'screenshot:PNG of the current tab'
    'text:visible text'
    'eval:run a JS expression'
    'extract:CSS selectors to JSON rows'
    'wait:block until the page shows a condition'
    'watch:stream page events'
    'click:click a ref or locator'
    'hover:move the pointer onto a ref, locator or point'
    'drag:press, move and release the pointer'
    'scroll:turn the wheel over a ref, locator or point'
    'fill:fill a ref or locator'
    'select:pick options of a dropdown by label or value'
    'upload:put files into a file input or a file chooser'
    'download:click a ref or locator and save the file it downloads'
    'press:press a key'
    'type:type text into the focused element'
    'paste:paste text or HTML into the focused element'
    'dialog:accept or dismiss an alert, confirm or prompt'
    'challenge:detect a CAPTCHA, or hand it to a person'
    'handoff:ask a person to do one step in the tab, and wait for the answer'
    'network:list, get or record requests'
    'route:block or mock requests'
    'login:sign in by hand in a visible tab'
    'cookies:list cookies'
    'state:save, load, import or export login state'
    'proxy:route hosts through https or http proxies'
    'console:console messages (debug profile)'
    'errors:page errors (debug profile)'
    'trace:record a Playwright trace (debug profile)'
    'cdp:raw CDP call or help (debug profile)'
    'devtools-url:DevTools URL (debug profile)'
    'profile:create a profile'
    'session:show, label or close sessions'
    'sessions:list sessions'
    'daemon:status, stop or logs'
    'audit:recent login copies and uploads, and their approvals'
    'run:run a TypeScript or JavaScript file with a connected browser'
    'pipe:run JSON requests from stdin'
    'completions:print a shell completion script'
  )

  local -a locator_args
  locator_args=(
    '--role[ARIA role]:role:(button link textbox checkbox radio combobox option heading listitem row cell tab menuitem dialog img)'
    '--name[accessible name, with --role]:name:'
    '--text[visible text]:text:'
    '--label[form label]:text:'
    '--selector[CSS selector]:css:'
    '--exact[match the whole name or text]'
    '--nth[pick the nth match, from 0]:n:'
    '--frame[iframe CSS selector]:css:'
  )

  local -a pointer_target_args
  pointer_target_args=('--at[viewport point]:x,y:' '--ref[ref from the latest snapshot]:ref:')
  local note_arg='--note[label beside the pointer]:text:'
  local hold_arg='--hold[keys held meanwhile]:keys:_values -s , key shift control alt meta primary'

  _arguments -C \\
    '--profile[browser profile]:profile:' \\
    '--session[session name]:session:_patchrome_sessions' \\
    '--json[print JSON]' \\
    '--timeout-ms[timeout in ms]:ms:' \\
    '1: :->command' \\
    '*:: :->args' && return

  case $state in
    command) _describe -t commands 'patchrome command' commands ;;
    args)
      case $words[1] in
        switch|close) _patchrome_tabs ;;
        sessions) _patchrome_sessions ;;
        session)
          if (( CURRENT == 2 )); then _values 'action' label close history
          elif [[ $words[2] == history ]]; then _arguments '--format[script format]:format:(sh jsonl)' '--out[write to a file]:file:_files'
          elif [[ $words[2] == close ]]; then _patchrome_sessions
          fi
          ;;
        network) (( CURRENT == 2 )) && _values 'action' list get har ;;
        route) (( CURRENT == 2 )) && _values 'action' block mock list clear ;;
        state) (( CURRENT == 2 )) && _values 'action' save load import export ;;
        proxy)
          if (( CURRENT == 2 )); then _values 'action' add remove list rule test clear
          elif [[ $words[2] == rule ]] && (( CURRENT == 3 )); then _values 'action' add remove list
          elif [[ $words[2] == add ]]; then _arguments '--username[proxy username]:user:' '--password-stdin[read the password from stdin]' '--password-env[read the password from this variable]:variable:_parameters'
          fi
          ;;
        trace) (( CURRENT == 2 )) && _values 'action' start stop ;;
        daemon) (( CURRENT == 2 )) && _values 'action' status stop logs ;;
        cdp) (( CURRENT == 2 )) && _values 'action' help ;;
        completions) _values 'shell' zsh ;;
        wait) _arguments $locator_args '--url[URL glob]:glob:' '--title[title text]:text:' '--gone[wait for it to go away]' '--load[load state]:state:(load domcontentloaded networkidle)' ;;
        click) _arguments $locator_args $pointer_target_args '--button[mouse button]:button:(left right middle)' '--double[double click]' $hold_arg $note_arg ;;
        hover) _arguments $locator_args $pointer_target_args $note_arg ;;
        drag) _arguments $locator_args $pointer_target_args '--to[viewport point or ref]:x,y or ref:' '--button[mouse button]:button:(left right middle)' $hold_arg $note_arg ;;
        scroll) _arguments $locator_args $pointer_target_args $hold_arg $note_arg '1:direction:(up down left right)' '2:pixels:' ;;
        fill|select) _arguments $locator_args ;;
        download) _arguments $locator_args '--ref[ref from the latest snapshot]:ref:' '--out[write to a file]:file:_files' ;;
        upload) _arguments $locator_args '--ref[ref from the latest snapshot]:ref:' '*:file:_files' ;;
        snapshot) _arguments $locator_args '--viewport[only what the viewport shows]' '--ref[ref from the latest snapshot]:ref:' '--inline[print the value]' '--out[write to a file]:file:_files' ;;
        text) _arguments $locator_args '--pages[pages of a PDF]:pages, such as 1,5-6:' '--inline[print the value]' '--out[write to a file]:file:_files' ;;
        screenshot|extract|eval) _arguments $locator_args '--inline[print the value]' '--out[write to a file]:file:_files' ;;
        run) _arguments '1:script:_files -g "*.(ts|js|mts|mjs)"' ;;
        paste) _arguments '--html[HTML file, or - for stdin]:file:_files' '1:text:' ;;
        pipe) _arguments '--bail[stop at the first failure]' ;;
        dialog) _values 'answer' accept dismiss ;;
        challenge) _arguments '--handoff[raise the tab and wait for a person]' ;;
        watch) _arguments '--events[event kinds]:events:_values -s , event navigation load response console error' '--url[URL glob]:glob:' '--count[stop after n events]:n:' ;;
      esac
      ;;
  esac
}

compdef _patchrome patchrome
`;
