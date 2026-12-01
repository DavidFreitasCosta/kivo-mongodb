// Ajudantes para mostrar resultados no terminal de um jeito fácil de ler.

const BRL = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" });
const NUMBER = new Intl.NumberFormat("pt-BR");

export function toNumber(value) {
  if (value === null || value === undefined) return 0;
  return Number(value?._bsontype === "Decimal128" ? value.toString() : value);
}

export const money = (value) => BRL.format(toNumber(value));
export const number = (value) => NUMBER.format(toNumber(value));

// Converte tipos do MongoDB (Decimal128, Date, ObjectId) em texto simples, em qualquer profundidade
export function toPlain(value) {
  if (value === null || value === undefined) return value;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (value._bsontype === "Decimal128") return value.toString();
  if (value._bsontype === "ObjectId") return `ObjectId(${value.toHexString().slice(-6)})`;
  if (Array.isArray(value)) return value.map(toPlain);
  if (typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, toPlain(inner)]));
  }
  return value;
}

// Gráfico de barras em texto: uma linha por item, barra proporcional ao maior valor
export function barChart(rows, { label, value, format = number, width = 30 }) {
  const values = rows.map((row) => toNumber(value(row)));
  const max = Math.max(...values, 0);
  const labelWidth = Math.max(...rows.map((row) => label(row).length), 0);
  return rows
    .map((row, index) => {
      const size = max > 0 ? Math.round((values[index] / max) * width) : 0;
      const bar = "█".repeat(size) || "▏";
      return `  ${label(row).padEnd(labelWidth)} │ ${bar} ${format(values[index])}`;
    })
    .join("\n");
}

export function title(text) {
  console.log(`\n${"═".repeat(text.length + 4)}\n  ${text}\n${"═".repeat(text.length + 4)}`);
}
