import { Bot, MessageSquare, Monitor } from 'lucide-vue-next';
import { ref } from 'vue';

export const primaryPages = [
  { id: 'chats', label: '对话', icon: MessageSquare },
  { id: 'agents', label: 'Agents', icon: Bot },
  { id: 'compute', label: 'Compute', icon: Monitor },
] as const;

export type Page = (typeof primaryPages)[number]['id'] | 'settings';

export function useNavigation() {
  const page = ref<Page>('chats');
  function navigate(next: Page) {
    page.value = next;
  }
  return { page, navigate };
}
