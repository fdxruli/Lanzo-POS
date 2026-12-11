export const GLOBAL_SHELL_TOOL_REQUEST = 'lanzo:global-shell-tool-request';

export const GLOBAL_SHELL_TOOLS = Object.freeze({
  assistant: 'assistant',
  diagnostics: 'diagnostics'
});

export const requestGlobalShellTool = (tool, trigger) => {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent(GLOBAL_SHELL_TOOL_REQUEST, {
    detail: { tool, trigger }
  }));
};
