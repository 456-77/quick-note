/**
 * 加密仓库的解锁界面（0.40.24「仓库进行加密访问」）。
 *
 * 当前仓库开启加密且未解锁时，App 用它整个替换主界面（不渲染编辑区/文件树，
 * 锁定期间键盘快捷键也被拦截）：输入仓库密码解锁；忘记密码走「邮箱托管恢复」
 * （向已验证的恢复邮箱发验证码 → 服务端解出 DEK → 设置新密码并解锁）。
 * 本地磁盘仍是明文——这层是应用层的访问验证 + 同步密钥解锁，不是磁盘加密。
 */

import { useState } from "react";
import {
  sendEmailBindCode,
  sendRecoveryCode,
  verifyEmailBind,
  verifyRecoveryCode,
  type CloudCreds,
} from "../lib/vaultEnc.ts";

interface VaultLockScreenProps {
  /** 显示用仓库名（云端仓库名 / 文件夹名）。 */
  vaultLabel: string;
  /** 云端仓库名（恢复接口用）。 */
  vaultName: string;
  /** 同步账号凭据（恢复流程调云端接口用）。 */
  creds: CloudCreds;
  onUnlock: (password: string) => Promise<void>;
  /** 邮箱恢复拿到 DEK 后重设密码并解锁。 */
  onResetPassword: (dekB64: string, newPassword: string) => Promise<void>;
  /** 离线恢复密钥：直接用恢复密钥解出 DEK、设新密码并解锁（0.40.28，无需联网）。 */
  onResetWithRecoveryKey: (recoveryCode: string, newPassword: string) => Promise<void>;
  /** 打开其他仓库（锁屏上的逃生口：不想解锁时可切仓库）。 */
  onOpenVault: () => void;
}

type Mode = "unlock" | "recovery" | "bind" | "recoveryKey";
type RecoveryStep = "request" | "verify" | "reset";

const MIN_PASSWORD_LEN = 6;

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export default function VaultLockScreen({
  vaultLabel,
  vaultName,
  creds,
  onUnlock,
  onResetPassword,
  onResetWithRecoveryKey,
  onOpenVault,
}: VaultLockScreenProps) {
  const [mode, setMode] = useState<Mode>("unlock");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  // 恢复流程状态
  const [step, setStep] = useState<RecoveryStep>("request");
  const [maskedEmail, setMaskedEmail] = useState("");
  const [code, setCode] = useState("");
  const [dek, setDek] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  // 绑定恢复邮箱状态
  const [email, setEmail] = useState("");
  const [emailCode, setEmailCode] = useState("");
  const [emailSent, setEmailSent] = useState(false);
  // 离线恢复密钥流程（0.40.28）
  const [rkCode, setRkCode] = useState("");
  const [rkNewPass, setRkNewPass] = useState("");
  const [rkConfirmPass, setRkConfirmPass] = useState("");

  const resetFeedback = () => {
    setError(null);
    setMessage(null);
  };

  const submitUnlock = async () => {
    if (!password) {
      setError("请输入仓库密码");
      return;
    }
    setBusy(true);
    resetFeedback();
    try {
      await onUnlock(password);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const openRecovery = () => {
    resetFeedback();
    setMode("recovery");
    setStep("request");
    setCode("");
    setDek("");
    setNewPassword("");
    setConfirmPassword("");
  };

  const requestRecoveryCode = async () => {
    setBusy(true);
    resetFeedback();
    try {
      const res = await sendRecoveryCode(creds, vaultName);
      setMaskedEmail(res?.email || "");
      setStep("verify");
      setMessage(`验证码已发送到恢复邮箱 ${res?.email || ""}，请查收（10 分钟内有效）`);
    } catch (e) {
      const text = errText(e);
      setError(text);
      if (text.includes("绑定并验证恢复邮箱") || text.includes("未设置邮箱恢复") || text.includes("未配置邮件")) {
        // 引导去绑定恢复邮箱 / 或提示服务端未配置
        if (text.includes("绑定并验证恢复邮箱")) {
          setMessage("下一步：先绑定并验证你的恢复邮箱。");
        }
      }
    } finally {
      setBusy(false);
    }
  };

  const submitRecoveryCode = async () => {
    if (!code.trim()) {
      setError("请输入邮箱里收到的 6 位验证码");
      return;
    }
    setBusy(true);
    resetFeedback();
    try {
      const res = await verifyRecoveryCode(creds, vaultName, code.trim());
      if (!res?.dek) throw new Error("服务端未返回恢复密钥");
      setDek(res.dek);
      setStep("reset");
      setMessage("验证成功，请设置新的仓库密码");
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const submitResetPassword = async () => {
    if (newPassword.length < MIN_PASSWORD_LEN) {
      setError(`新密码至少 ${MIN_PASSWORD_LEN} 位`);
      return;
    }
    if (newPassword !== confirmPassword) {
      setError("两次输入的密码不一致");
      return;
    }
    setBusy(true);
    resetFeedback();
    try {
      await onResetPassword(dek, newPassword);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const sendBindCode = async () => {
    const target = email.trim();
    if (!target || !target.includes("@")) {
      setError("请输入正确的邮箱地址");
      return;
    }
    setBusy(true);
    resetFeedback();
    try {
      await sendEmailBindCode(creds, target);
      setEmailSent(true);
      setMessage(`验证码已发送到 ${target}，请查收（10 分钟内有效）`);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const submitBindEmail = async () => {
    const target = email.trim();
    if (!emailCode.trim()) {
      setError("请输入邮箱里收到的 6 位验证码");
      return;
    }
    setBusy(true);
    resetFeedback();
    try {
      await verifyEmailBind(creds, target, emailCode.trim());
      // 绑定成功：回到恢复发码步骤
      setMode("recovery");
      setStep("request");
      setEmailCode("");
      setMessage(`恢复邮箱 ${target} 已绑定并验证，请点击「发送恢复验证码」`);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const submitRecoveryKey = async () => {
    if (!rkCode.trim()) {
      setError("请输入离线恢复密钥");
      return;
    }
    if (rkNewPass.length < MIN_PASSWORD_LEN) {
      setError(`新密码至少 ${MIN_PASSWORD_LEN} 位`);
      return;
    }
    if (rkNewPass !== rkConfirmPass) {
      setError("两次输入的密码不一致");
      return;
    }
    setBusy(true);
    resetFeedback();
    try {
      await onResetWithRecoveryKey(rkCode.trim(), rkNewPass);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const backToUnlock = () => {
    resetFeedback();
    setMode("unlock");
  };

  return (
    <div className="vault-lock-screen">
      <div className="vault-lock-card">
        <div className="vault-lock-icon" aria-hidden="true">
          🔒
        </div>
        <h2 className="vault-lock-title">加密仓库</h2>
        <p className="vault-lock-subtitle">{vaultLabel || vaultName}</p>

        {mode === "unlock" && (
          <>
            <p className="vault-lock-desc">
              该仓库已开启加密访问，请输入仓库密码解锁后继续使用与同步。
            </p>
            <form
              className="vault-lock-form"
              onSubmit={(event) => {
                event.preventDefault();
                void submitUnlock();
              }}
            >
              <input
                type="password"
                className="vault-lock-password"
                placeholder="仓库密码"
                autoComplete="off"
                autoFocus
                value={password}
                onChange={(event) => setPassword(event.target.value)}
              />
              <button type="submit" className="btn btn-primary vault-lock-submit" disabled={busy}>
                {busy ? "解锁中…" : "解锁"}
              </button>
            </form>
            <div className="vault-lock-actions">
              <button type="button" className="vault-lock-link vault-lock-forgot" onClick={openRecovery}>
                忘记密码？
              </button>
              <button
                type="button"
                className="vault-lock-link vault-lock-use-rk"
                onClick={() => {
                  resetFeedback();
                  setMode("recoveryKey");
                }}
              >
                使用恢复密钥
              </button>
              <button type="button" className="vault-lock-link vault-lock-open-vault" onClick={onOpenVault}>
                打开其他仓库…
              </button>
            </div>
          </>
        )}

        {mode === "recovery" && (
          <div className="vault-lock-recovery">
            <p className="vault-lock-desc">
              通过绑定的恢复邮箱验证身份后，可以重设仓库密码并解锁（服务端托管恢复）。
            </p>
            {step === "request" && (
              <div className="vault-lock-form">
                <button
                  type="button"
                  className="btn btn-primary vault-lock-send-code"
                  disabled={busy}
                  onClick={() => void requestRecoveryCode()}
                >
                  {busy ? "发送中…" : "发送恢复验证码"}
                </button>
                <button
                  type="button"
                  className="vault-lock-link vault-lock-bind-email"
                  onClick={() => {
                    resetFeedback();
                    setMode("bind");
                    setEmailSent(false);
                  }}
                >
                  还没绑定恢复邮箱？绑定 / 更换邮箱
                </button>
              </div>
            )}
            {step === "verify" && (
              <form
                className="vault-lock-form"
                onSubmit={(event) => {
                  event.preventDefault();
                  void submitRecoveryCode();
                }}
              >
                <input
                  type="text"
                  inputMode="numeric"
                  className="vault-lock-code-input"
                  placeholder={maskedEmail ? `6 位验证码（发往 ${maskedEmail}）` : "6 位验证码"}
                  autoComplete="off"
                  value={code}
                  onChange={(event) => setCode(event.target.value)}
                />
                <button type="submit" className="btn btn-primary vault-lock-verify" disabled={busy}>
                  {busy ? "验证中…" : "验证"}
                </button>
              </form>
            )}
            {step === "reset" && (
              <form
                className="vault-lock-form vault-lock-reset-form"
                onSubmit={(event) => {
                  event.preventDefault();
                  void submitResetPassword();
                }}
              >
                <input
                  type="password"
                  className="vault-lock-new-password"
                  placeholder={`新仓库密码（至少 ${MIN_PASSWORD_LEN} 位）`}
                  autoComplete="new-password"
                  value={newPassword}
                  onChange={(event) => setNewPassword(event.target.value)}
                />
                <input
                  type="password"
                  className="vault-lock-confirm-password"
                  placeholder="再次输入新密码"
                  autoComplete="new-password"
                  value={confirmPassword}
                  onChange={(event) => setConfirmPassword(event.target.value)}
                />
                <button type="submit" className="btn btn-primary vault-lock-reset-submit" disabled={busy}>
                  {busy ? "重置中…" : "重置密码并解锁"}
                </button>
              </form>
            )}
            <div className="vault-lock-actions">
              <button type="button" className="vault-lock-link vault-lock-back" onClick={backToUnlock}>
                返回输入密码
              </button>
            </div>
          </div>
        )}

        {mode === "recoveryKey" && (
          <div className="vault-lock-recoverykey">
            <p className="vault-lock-desc">
              输入生成加密访问时保存的离线恢复密钥，并设置新的仓库密码（无需联网）。
            </p>
            <form
              className="vault-lock-form vault-lock-rk-form"
              onSubmit={(event) => {
                event.preventDefault();
                void submitRecoveryKey();
              }}
            >
              <input
                type="text"
                className="vault-lock-rk-input"
                placeholder="离线恢复密钥（XXXX-XXXX-…）"
                autoComplete="off"
                autoFocus
                value={rkCode}
                onChange={(event) => setRkCode(event.target.value)}
              />
              <input
                type="password"
                className="vault-lock-rk-new-password"
                placeholder={`新仓库密码（至少 ${MIN_PASSWORD_LEN} 位）`}
                autoComplete="new-password"
                value={rkNewPass}
                onChange={(event) => setRkNewPass(event.target.value)}
              />
              <input
                type="password"
                className="vault-lock-rk-confirm-password"
                placeholder="再次输入新密码"
                autoComplete="new-password"
                value={rkConfirmPass}
                onChange={(event) => setRkConfirmPass(event.target.value)}
              />
              <button type="submit" className="btn btn-primary vault-lock-rk-submit" disabled={busy}>
                {busy ? "验证中…" : "验证并重设密码"}
              </button>
            </form>
            <div className="vault-lock-actions">
              <button type="button" className="vault-lock-link vault-lock-back" onClick={backToUnlock}>
                返回输入密码
              </button>
            </div>
          </div>
        )}

        {mode === "bind" && (
          <div className="vault-lock-bind">
            <p className="vault-lock-desc">
              绑定恢复邮箱：验证码发到该邮箱，验证后写入账号资料（未验证的邮箱不能用于恢复）。
            </p>
            <form
              className="vault-lock-form"
              onSubmit={(event) => {
                event.preventDefault();
                void submitBindEmail();
              }}
            >
              <input
                type="email"
                className="vault-lock-email-input"
                placeholder="恢复邮箱地址"
                autoComplete="off"
                value={email}
                onChange={(event) => setEmail(event.target.value)}
              />
              <button
                type="button"
                className="btn vault-lock-send-bind-code"
                disabled={busy}
                onClick={() => void sendBindCode()}
              >
                {busy ? "发送中…" : "发送绑定验证码"}
              </button>
              {emailSent && (
                <>
                  <input
                    type="text"
                    inputMode="numeric"
                    className="vault-lock-bind-code-input"
                    placeholder="6 位验证码"
                    autoComplete="off"
                    value={emailCode}
                    onChange={(event) => setEmailCode(event.target.value)}
                  />
                  <button type="submit" className="btn btn-primary vault-lock-bind-submit" disabled={busy}>
                    {busy ? "绑定中…" : "绑定邮箱"}
                  </button>
                </>
              )}
            </form>
            <div className="vault-lock-actions">
              <button type="button" className="vault-lock-link vault-lock-back" onClick={backToUnlock}>
                返回输入密码
              </button>
            </div>
          </div>
        )}

        {message && <p className="vault-lock-message">{message}</p>}
        {error && <p className="vault-lock-error">{error}</p>}
      </div>
    </div>
  );
}
