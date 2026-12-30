import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import { e2eEnvironment, mailFile } from "./env.ts";

// Accounts someone makes and keeps without an administrator. Each test is a person of their own.
const password = "a long enough password";
const newEmail = () => `e2e-${randomUUID().slice(0, 8)}@example.com`;

/** The link in the newest email to an address, from the stack's stand-in mail server. */
async function linkFor(email: string, page: string): Promise<string> {
  let link = "";
  await expect.poll(() => {
    const mails = existsSync(mailFile()) ? readFileSync(mailFile(), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { to: string; text: string }) : [];
    link = mails.filter((mail) => mail.to === email).map((mail) => new RegExp(`http\\S+/${page}#token=\\S+`).exec(mail.text)?.[0]).findLast(Boolean) ?? "";
    return link;
  }).not.toBe("");
  return link;
}
/** Asks for a link. The page's name matters: the sign-in page, which may still be showing, has a field with the same label. */
async function askForLink(page: Page, title: string, label: string, value: string) {
  const form = page.getByRole("region", { name: title });
  await form.getByLabel(label).fill(value);
  await form.getByRole("button", { name: "Send link" }).click();
}
async function signUp(page: Page): Promise<string> {
  const email = newEmail();
  await page.goto("/login");
  await page.getByRole("link", { name: "Create one" }).click();
  await askForLink(page, "Create an account", "Email", email);
  await expect(page.getByText("Check your email")).toBeVisible();
  await page.goto(await linkFor(email, "welcome"));
  await page.getByLabel("New password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page).toHaveURL(/\/runs$/);
  return email;
}
async function signIn(page: Page, username: string, secret: string) {
  await page.goto("/login");
  await page.getByLabel("Username").fill(username);
  await page.getByLabel("Password", { exact: true }).fill(secret);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
}

test("signs up, changes the password, and resets it by email", async ({ page }) => {
  const email = await signUp(page);
  await page.goto("/settings");
  await expect(page.getByText(email).first()).toBeVisible();
  await page.getByRole("button", { name: "Change password" }).click();
  const dialog = page.getByRole("dialog", { name: "Change password" });
  await dialog.getByLabel("Current password").fill("not this one");
  await dialog.getByLabel("New password", { exact: true }).fill("another good password");
  await dialog.getByRole("button", { name: "Change password" }).click();
  await expect(dialog.getByText("The current password is not right.")).toBeVisible();
  await dialog.getByLabel("Current password").fill(password);
  await dialog.getByRole("button", { name: "Change password" }).click();
  await expect(dialog).toBeHidden();

  await page.getByRole("button", { name: "Sign out" }).last().click();
  await expect(page).toHaveURL(/\/login/);
  await page.getByRole("link", { name: "Forgot password?" }).click();
  await askForLink(page, "Reset your password", "Username or email", email);
  await expect(page.getByText("a link is on its way")).toBeVisible();
  const reset = await linkFor(email, "reset-password");
  await page.goto(reset);
  await page.getByLabel("New password", { exact: true }).fill("chosen after the reset");
  await page.getByRole("button", { name: "Set password" }).click();
  await expect(page).toHaveURL(/\/runs$/);
  // The link is used up.
  await page.goto("/login");
  await page.goto(reset);
  await page.getByLabel("New password", { exact: true }).fill("one more password");
  await page.getByRole("button", { name: "Set password" }).click();
  await expect(page.getByRole("alert")).toContainText("used already or has expired");
});

test("changes the email address once the new one is confirmed", async ({ page }) => {
  await signUp(page);
  const next = newEmail();
  await page.goto("/settings");
  await page.getByRole("button", { name: "Change email" }).click();
  await page.getByLabel("New email address").fill(next);
  await page.getByLabel("Current password").fill(password);
  await page.getByRole("button", { name: "Send link" }).click();
  await page.goto(await linkFor(next, "confirm-email"));
  await page.getByRole("button", { name: "Confirm address" }).click();
  await expect(page.getByText(`${next} is confirmed.`)).toBeVisible();
});

test("connects a provider in Settings, then signs in with it", async ({ page }) => {
  const email = await signUp(page);
  await page.goto("/settings");
  await page.getByRole("button", { name: "Connect Test ID" }).click();
  await page.getByLabel("Current password").fill(password);
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByText("Test ID is connected.")).toBeVisible();
  await page.getByRole("button", { name: "Sign out" }).last().click();
  await expect(page).toHaveURL(/\/login/);
  await page.getByRole("button", { name: "Continue with Test ID" }).click();
  await expect(page).toHaveURL(/\/runs$/);
  await page.goto("/settings");
  await expect(page.getByText(email).first()).toBeVisible();
});

test("takes a reset link from the operator's command", async ({ page }) => {
  const email = await signUp(page);
  const printed = execFileSync(process.execPath, ["--import", "tsx", "apps/api/src/reset-password-cli.ts", email],
    { env: { ...process.env, ...e2eEnvironment() }, encoding: "utf8" });
  await page.goto(/http\S+/.exec(printed)![0]);
  await page.getByLabel("New password", { exact: true }).fill("from the operator");
  await page.getByRole("button", { name: "Set password" }).click();
  await expect(page).toHaveURL(/\/runs$/);
  await page.context().clearCookies();
  await signIn(page, email, password);
  await expect(page.getByRole("alert")).toContainText("Invalid username or password");
});
