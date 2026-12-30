/** What happened at the identity provider, from the `provider` parameter the API sends the browser back with. */
export function providerNotice(outcome: string, name: string): string {
  switch (outcome) {
    case "connected": return `${name} is connected. You can use it to sign in.`;
    case "cancelled": return "You cancelled at the provider.";
    case "expired": return "That took too long or was opened in another browser. Try again.";
    case "no-account": return "No account here is connected to that sign-in. If you have one, sign in with your password and connect it in Settings.";
    case "taken": return "That sign-in or its email address already belongs to an account. If it is yours, sign in with your password and connect it in Settings.";
    default: return "The provider could not confirm who you are. Try again, or ask whoever runs this installation.";
  }
}
