/** 名片和口述不一致：选中状态、改选后字段的内容（states.md §3.2）。 */
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { chooseSource, omittedText, selectedSource, type CardConflict } from "@/lib/card-conflicts";
import type { LeadFields } from "@/lib/lead-fields";
import { CardConflicts } from "./card-conflicts";

afterEach(cleanup);

const city: CardConflict = {
  field: "city",
  target: "city",
  card: "Bremen",
  spoken: "Hamburg",
  default: "card",
};
const phone: CardConflict = {
  field: "phone",
  target: "contact_details",
  card: "+49 421 000 0000",
  spoken: "+49 170 000 0000",
  default: "card",
};
const job: CardConflict = {
  field: "job_title",
  target: "notes",
  card: "采购经理",
  spoken: "采购",
  default: "card",
};

describe("选中哪一边", () => {
  it("整个字段的值：完全一样才算；第三个值或清空都不选中", () => {
    expect(selectedSource(city, " Bremen ")).toBe("card");
    expect(selectedSource(city, "Hamburg")).toBe("spoken");
    expect(selectedSource(city, "Bremen Nord")).toBeNull();
    expect(selectedSource(city, null)).toBeNull();
  });

  it("字段里的一段：只有一个在才算；都在、都不在不选中", () => {
    const text = `微信 lena_v\n${phone.card}`;
    expect(selectedSource(phone, text)).toBe("card");
    expect(selectedSource(phone, `${text}，${phone.spoken}`)).toBeNull();
    expect(selectedSource(phone, "微信 lena_v")).toBeNull();
  });

  it("一个值包含另一个：写着长的只算长的", () => {
    expect(selectedSource(job, "职位：采购经理")).toBe("card");
    expect(selectedSource(job, "职位：采购")).toBe("spoken");
    expect(selectedSource(job, "采购经理，另一位是采购")).toBeNull();
  });
});

describe("改选", () => {
  it("只换这一处的值，其他文字不动；换回来和原来一样", () => {
    const text = `电话 ${phone.card}\n微信 lena_v`;
    const spoken = chooseSource(phone, text, "spoken");
    expect(spoken).toBe(`电话 ${phone.spoken}\n微信 lena_v`);
    expect(chooseSource(phone, spoken, "card")).toBe(text);
  });

  it("两个都不在：另起一行加在末尾；字段是空的就直接填", () => {
    expect(chooseSource(phone, "微信 lena_v\n", "card")).toBe(`微信 lena_v\n${phone.card}`);
    expect(chooseSource(phone, null, "card")).toBe(phone.card);
    expect(chooseSource(city, "Berlin", "spoken")).toBe("Hamburg");
  });

  it("值互相包含、带替换记号时也只换一次；点已选中的不变", () => {
    expect(chooseSource(job, "职位：采购", "card")).toBe("职位：采购经理");
    expect(chooseSource(job, "职位：采购经理", "spoken")).toBe("职位：采购");
    expect(chooseSource(job, "职位：采购经理", "card")).toBe("职位：采购经理");
    expect(chooseSource({ ...job, card: "A$&B", spoken: "C" }, "职位：C", "card")).toBe(
      "职位：A$&B",
    );
  });

  it("任何一种开头，点了某一行之后选中的就是那一行", () => {
    for (const conflict of [city, phone, job])
      for (const start of [
        null,
        "",
        "别的",
        conflict.card,
        conflict.spoken,
        `x ${conflict.card}`,
        `${conflict.card} ${conflict.spoken}`,
      ])
        for (const source of ["card", "spoken"] as const)
          expect(selectedSource(conflict, chooseSource(conflict, start, source))).toBe(source);
  });
});

function Form({ initial, readOnly }: { initial: Partial<LeadFields>; readOnly?: boolean }) {
  const [values, setValues] = useState(initial);
  return (
    <>
      <CardConflicts
        conflicts={readOnly ? [city, phone] : [city]}
        values={values}
        onChange={(target, value) => setValues({ ...values, [target]: value })}
        readOnly={readOnly}
        deciderName="李强"
      />
      <output>{values.city}</output>
    </>
  );
}

describe("界面", () => {
  it("1 处：标题写字段名；改选换字段的值，“（默认）”不挪；填了第三个值有说明", async () => {
    render(<Form initial={{ city: "Bremen" }} />);
    screen.getByRole("radiogroup", { name: "城市：名片和口述不一致" });
    screen.getByText("已按默认选好，不对的点另一个。");
    const card = screen.getByRole("radio", { name: /Bremen\s*名片（默认）/ });
    expect((card as HTMLInputElement).checked).toBe(true);
    await userEvent.click(screen.getByRole("radio", { name: /Hamburg\s*口述/ }));
    expect(screen.getByRole("status").textContent).toBe("Hamburg");
    screen.getByRole("radio", { name: /Bremen\s*名片（默认）/ });
    cleanup();
    render(<Form initial={{ city: "Berlin" }} />);
    screen.getByText("你在下面填了别的内容。");
  });

  it("只读：标出选中的，点不了，最后一句写由谁处理，不写“已按默认选好”", () => {
    render(<Form initial={{ city: "Hamburg", contact_details: phone.card }} readOnly />);
    screen.getByRole("heading", { name: "名片和口述有 2 处不一致" });
    screen.getByText("要由 李强 或管理员处理。");
    expect(screen.queryByText(/已按默认选好/)).toBeNull();
    const radios = screen.getAllByRole("radio") as HTMLInputElement[];
    expect(radios.every((radio) => radio.disabled)).toBe(true);
    expect(radios.map((radio) => radio.checked)).toEqual([false, true, true, false]);
  });

  it("备注放不下：只列没写进去的几项", () => {
    expect(omittedText([])).toBeNull();
    expect(omittedText(["address", "website"])).toBe(
      "备注放不下了：名片上的地址、网站没写进去，在“看原文”里能看到。",
    );
  });
});
