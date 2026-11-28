const images = import.meta.glob<string>('./avatars/*.png', { eager: true, query: '?url', import: 'default' });

export const avatarGroups = [
  {
    label: '机器人',
    options: [
      { id: 'terminal', name: '终端机器人' },
      { id: 'sprout-bot', name: '芽芽机器人' },
      { id: 'mail-bot', name: '邮差机器人' },
      { id: 'glow-bot', name: '灯泡机器人' },
    ],
  },
  {
    label: '动物',
    options: [
      { id: 'penguin', name: '小企鹅' },
      { id: 'fox', name: '小狐狸' },
      { id: 'frog', name: '小青蛙' },
      { id: 'cat', name: '软糖猫' },
    ],
  },
  {
    label: '太空',
    options: [
      { id: 'saturn', name: '奶油土星' },
      { id: 'rocket', name: '小火箭' },
      { id: 'alien', name: '月面访客' },
      { id: 'star', name: '晚安星星' },
    ],
  },
  {
    label: '小食',
    options: [
      { id: 'cup', name: '热可可' },
      { id: 'peach', name: '蜜桃' },
      { id: 'donut', name: '草莓甜甜圈' },
      { id: 'onigiri', name: '饭团' },
    ],
  },
  {
    label: '自然',
    options: [
      { id: 'cactus', name: '仙人掌' },
      { id: 'shroom', name: '星点蘑菇' },
      { id: 'flower', name: '太阳花' },
    ],
  },
  {
    label: '天气',
    options: [
      { id: 'cloud', name: '小雨云' },
      { id: 'sun', name: '晴天' },
      { id: 'moon', name: '晚月' },
    ],
  },
  {
    label: '奇幻',
    options: [
      { id: 'ghost', name: '友善幽灵' },
      { id: 'potion', name: '葡萄药水' },
    ],
  },
];

const presets = avatarGroups.flatMap(({ options }) => options.map(({ id }) => id));
const uploadedAvatar = /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/;

export function agentAvatar({ id, avatar }: { id: string; avatar?: string }) {
  if (avatar && (presets.includes(avatar) || uploadedAvatar.test(avatar))) return avatar;
  let hash = 0;
  for (const char of id) hash = (Math.imul(hash, 31) + char.charCodeAt(0)) >>> 0;
  return presets[hash % presets.length];
}

export function avatarSource(avatar: string) {
  return images[`./avatars/${avatar}.png`] ?? (uploadedAvatar.test(avatar) ? avatar : images['./avatars/terminal.png']);
}

export function randomAvatar(excluded: string[]) {
  const unused = presets.filter((avatar) => !excluded.includes(avatar));
  const pool = unused.length ? unused : presets;
  return pool[Math.floor(Math.random() * pool.length)];
}

export function isPresetAvatar(avatar: string) {
  return presets.includes(avatar);
}
