/**
 * A password field whose value never appears in the page's HTML.
 *
 * React mirrors a controlled input's value into its `value` attribute, so a
 * password typed into one sat in the DOM where the inspector showed it as
 * plain text (VAPT finding 3). This input is uncontrolled: the browser holds
 * what was typed, and the parent hears about changes through onChange(value)
 * or reads it through a ref. To clear it, give it a new `key`, or set
 * ref.current.value = ''.
 *
 * Autocomplete is off (VAPT finding 10), so the browser does not offer to
 * store or refill it.
 */
export default function PasswordInput({ onChange, ...props }) {
  return (
    <input
      type="password"
      autoComplete="off"
      autoCapitalize="off"
      autoCorrect="off"
      spellCheck={false}
      {...props}
      onChange={onChange ? (e) => onChange(e.target.value) : undefined}
    />
  );
}
