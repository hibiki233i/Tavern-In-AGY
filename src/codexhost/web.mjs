import { mount } from './page.mjs';

export function activate(api) {
  if (!api.rightSidebar?.registerTab) return;
  const dispose = api.rightSidebar.registerTab({
    id:'reader',
    title:{en:'Tavern Studio','zh-CN':'酒馆书房'},
    description:{en:'Character cards and interactive fiction','zh-CN':'阅读与续写当前存档'},
    icon:'data:image/svg+xml,'+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="none" stroke="#b46b43" stroke-width="2" stroke-linejoin="round" d="M2 4q6-2 10 2 4-4 10-2v15q-6-2-10 1-4-3-10-1ZM12 6v14"/></svg>'),
    keepMounted:true,showInGuide:true,pinInStrip:true,
    render(container,context) {
      return mount(container,api,context);
    },
  });
  api.track(dispose);
}
