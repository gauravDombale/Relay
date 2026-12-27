// Fails on purpose: an unbuilt check must never look like a passing one.
const [name, phase] = process.argv.slice(2);
console.error(
  `${name} is not implemented yet. It is planned for Phase ${phase}; see docs/backlog.md.`,
);
process.exit(1);
