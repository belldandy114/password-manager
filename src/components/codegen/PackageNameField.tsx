/**
 * 包名输入 + 即时校验（OpenApiTab / ElementLibTab 共用）。
 *
 * 只做展示与拦截提示，真判定来自纯函数 `utils/codegen/checkJavaPackageInput`。
 * 非法值时：输入框 aria-invalid=true、下方红字给出中文原因；调用方在 generate()
 * 里必须再判一次 `checkJavaPackageInput(value).ok`，非法一律不发生成请求（双保险）。
 * 留空合法（= 用该目标的老默认包），不显示红字。
 */
import { Field } from '../ui';
import { checkJavaPackageInput } from '../../utils/codegen/javaPackage';

export interface PackageNameFieldProps {
  value: string;
  onChange: (next: string) => void;
  /** 默认提示（hint），非法时会被红色原因替换 */
  hint?: string;
  placeholder?: string;
  label?: string;
}

export function PackageNameField({
  value,
  onChange,
  hint = '缺省走该目标默认包；会逐段校验合法性',
  placeholder = 'api',
  label = '包名',
}: PackageNameFieldProps) {
  const check = checkJavaPackageInput(value);
  const showError = !check.ok && !!value.trim();
  return (
    <Field label={label} hint={hint}>
      <input
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        aria-invalid={showError}
        aria-describedby={showError ? 'pkg-field-error' : undefined}
        data-el="pkg-input"
        style={showError ? { borderColor: 'var(--danger)' } : undefined}
      />
      {showError && (
        <div
          id="pkg-field-error"
          className="input-hint"
          role="alert"
          data-el="pkg-error"
          style={{ color: 'var(--danger)' }}
        >
          {check.message}
        </div>
      )}
    </Field>
  );
}

/**
 * 生成前的统一拦截：非法包名返回给 addToast 的文案；合法返回空串。
 * 调用方 `const why = packageBlockReason(pkg); if (why) { addToast(why, 'error'); return; }`。
 */
export function packageBlockReason(raw: string): string {
  const check = checkJavaPackageInput(raw);
  return check.ok ? '' : check.message;
}
