export function publicBotIdentity(botKey: string) {
    const raw = botKey.replace(/^bot_/, '');
    return { botKey, username: raw ? raw.charAt(0).toUpperCase() + raw.slice(1) : botKey };
}
