import './petMenu.css';
import { tauri } from './desktopApi';

const items = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
const pause = document.querySelector<HTMLButtonElement>('#pause')!;

async function refresh() {
  if (!tauri) return;
  const paused = await tauri.core.invoke<boolean>('pet_menu_paused');
  pause.textContent = paused ? '恢复键鼠响应' : '暂停键鼠响应';
  pause.dataset.action = paused ? 'resume' : 'pause';
}

function opened() {
  items[0].focus({ preventScroll: true });
  void refresh().catch(console.error);
}

function dismiss(action?: string) {
  void tauri?.core.invoke('close_pet_menu', { action: action ?? null }).catch(console.error);
}

for (const item of items) {
  item.addEventListener('click', () => {
    // 「看看余额」：本地触发余额刷新（不走菜单动作，桌面端直接调桥接命令）
    if (item.dataset.action === 'checkBalance') {
      void tauri?.core.invoke('refresh_balance').catch(console.error);
    }
    dismiss(item.dataset.action === 'checkBalance' ? undefined : item.dataset.action);
  });
}
document.addEventListener('keydown', event => {
  const current = items.indexOf(document.activeElement as HTMLButtonElement);
  let next: number;
  switch (event.key) {
    case 'Escape':
    case 'Tab':
      event.preventDefault();
      dismiss();
      return;
    case 'Home': next = 0; break;
    case 'End': next = items.length - 1; break;
    case 'ArrowDown': next = (current + 1) % items.length; break;
    case 'ArrowUp': next = (current - 1 + items.length) % items.length; break;
    default: return;
  }
  event.preventDefault();
  items[next].focus();
});
document.addEventListener('contextmenu', event => event.preventDefault());
window.addEventListener('focus', opened);
if (document.hasFocus()) opened();
