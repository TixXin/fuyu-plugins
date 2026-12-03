import { useEffect, useState } from "react";

export default function apply(ctx: any) {
  function Count() {
    const [count, setCount] = useState<number | null>(null);
    useEffect(() => {
      ctx.host.call("count", {}).then((value: number) => setCount(value), () => setCount(-1));
    }, []);
    return <span className="market-ci-demo">{count === null ? "…" : `#${count}`}</span>;
  }
  ctx.slots.add("island.collapsed/v1", { id: "count", component: Count, label: { "zh-CN": "计数", en: "Count" } });
}
