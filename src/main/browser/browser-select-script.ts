/** Fixed native-only projection. No collection, attribute or text subtree is copied wholesale. */
export const READ_NATIVE_OPTIONS = `function() {
  if (this.ownerDocument !== document || !this.isConnected) return "wrong-input-target";
  if (!(this instanceof HTMLSelectElement) || this.matches(":disabled") || this.multiple) return "not-native-select";
  let remaining = 800, chars = 50000, selected = -1;
  const options = [], labels = new Set(), values = new Set();
  const collapse = text => text.replace(/\\s+/g, " ").trim();
  const visit = (parent, group) => {
    for (let node = parent.firstChild; node; node = node.nextSibling) {
      if (--remaining < 0) return false;
      if (node.nodeType === 3 || node.nodeType === 8) continue;
      if (node instanceof HTMLOptGroupElement && !group) {
        if (!visit(node, true)) return false;
        continue;
      }
      if (!(node instanceof HTMLOptionElement) || options.length >= 200) return false;
      const rawValue = node.getAttribute("value"), rawLabel = node.getAttribute("label");
      chars -= (rawValue?.length ?? 0) + (rawLabel?.length ?? 0);
      if (chars < 0) return false;
      let text = "";
      for (let part = node.firstChild; part; part = part.nextSibling) {
        if (--remaining < 0 || part.nodeType !== 3 || part.length > chars) return false;
        chars -= part.length;
        text += part.data;
      }
      const label = collapse(rawLabel ?? text);
      const value = rawValue ?? collapse(text);
      if (rawValue === null && rawLabel === null) chars -= value.length;
      if (chars < 0 || labels.has(label) || values.has(value)) return false;
      labels.add(label);
      values.add(value);
      if (node.selected) selected = options.length;
      options.push({ value, label, disabled: node.disabled || (group && parent.disabled) });
    }
    return true;
  };
  return visit(this, false) && options.length ? { options, selected } : "ambiguous-select";
}`;

/** Composition is fixed at build time. The requested value travels only as a protocol argument. */
export const SELECT_NATIVE_OPTION = `function(value) {
  const read = ${READ_NATIVE_OPTIONS};
  const before = read.call(this);
  if (!before.options) return false;
  const index = before.options.findIndex(option => option.value === value && !option.disabled);
  if (index < 0) return false;
  const nodes = Array.from(this.options);
  this.value = value;
  this.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
  this.dispatchEvent(new Event("change", { bubbles: true }));
  const after = read.call(this);
  return after.selected === index && JSON.stringify(before.options) === JSON.stringify(after.options)
    && nodes.every((option, i) => this.options[i] === option);
}`;

export const BROWSER_ACTION_WORLD = "ave-browser-actions";
