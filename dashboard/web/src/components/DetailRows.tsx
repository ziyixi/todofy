/** The rows under a detail window's chart: what, and how it stands. */
export function DetailRows({ items }: { items: readonly (readonly [name: string, value: string])[] }) {
  return (
    <ul className="pc-detail-rows">
      {items.map(([name, value]) => (
        <li key={name}>
          <span>{name}</span>
          <span>{value}</span>
        </li>
      ))}
    </ul>
  );
}
