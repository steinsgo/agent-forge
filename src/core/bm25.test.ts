import { describe, expect, it } from "vitest";
import { Bm25Index, jaccard, stem, tokenize } from "./bm25.js";

describe("tokenize", () => {
  it("lowercases words, drops stopwords and bigrams CJK", () => {
    expect(tokenize("The PDF Extractor for invoices")).toEqual(["pdf", "extractor", "invoic"]);
    expect(tokenize("上下文工程")).toEqual(["上下", "下文", "文工", "工程"]);
    expect(tokenize("用 Python 解析")).toEqual(["用", "解析", "python"]);
  });
});

describe("Bm25Index", () => {
  it("stems common English endings", () => {
    const same = (a: string, b: string) => expect(stem(a)).toBe(stem(b));
    same("commits", "commit");
    same("committed", "commit");
    same("conventional", "convention");
    same("uses", "use");
    same("databases", "database");
    same("running", "run");
    same("boxes", "box");
    expect(stem("status")).toBe("status");
    expect(stem("v2")).toBe("v2");
  });

  it("ranks relevant documents first", () => {
    const idx = new Bm25Index([
      { id: "pdf", text: "Extract text and tables from PDF files" },
      { id: "xlsx", text: "Create spreadsheets and charts in Excel" },
      { id: "git", text: "Write commit messages and review diffs" },
      { id: "zh", text: "上下文工程：压缩工具输出以节省令牌" },
    ]);
    expect(idx.search("parse a pdf invoice")[0]?.id).toBe("pdf");
    expect(idx.search("excel chart")[0]?.id).toBe("xlsx");
    expect(idx.search("如何节省令牌")[0]?.id).toBe("zh");
    expect(idx.search("zzz")).toEqual([]);
    expect(idx.size).toBe(4);
  });

  it("measures similarity", () => {
    expect(jaccard("user prefers dark mode", "User prefers dark mode!")).toBe(1);
    expect(jaccard("alpha beta", "gamma delta")).toBe(0);
  });
});
