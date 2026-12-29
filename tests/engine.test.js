// 运行：node --test tests/engine.test.js
// fixtures 为合成内容，.doc 由同名 .docx 经 LibreOffice 转换得到。
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const JSZip = require("../vendor/jszip.min.js");

// Node 没有 DOMParser，这里提供引擎用到的最小子集。
class MiniDOMParser {
  parseFromString(xml) {
    const make = (nodeName) => ({
      nodeType: 1,
      nodeName,
      localName: nodeName.replace(/^.*:/, ""),
      childNodes: [],
      get textContent() {
        return this.childNodes.map((c) => c.textContent).join("");
      },
    });
    const root = make("#document");
    const stack = [root];
    const decode = (s) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
    for (const m of xml.matchAll(/<\?[^>]*\?>|<\/[^>]+>|<([^\s/>]+)[^>]*?(\/?)>|[^<]+/g)) {
      const top = stack[stack.length - 1];
      if (m[0].startsWith("<?")) continue;
      if (m[0].startsWith("</")) stack.pop();
      else if (m[1]) {
        const el = make(m[1]);
        top.childNodes.push(el);
        if (!m[2]) stack.push(el);
      } else top.childNodes.push({ nodeType: 3, textContent: decode(m[0]) });
    }
    const find = (el, name) =>
      el.childNodes.flatMap((c) => (c.nodeType !== 1 ? [] : (c.nodeName === name ? [c] : []).concat(find(c, name))));
    return { documentElement: root.childNodes[0], getElementsByTagName: (n) => find(root, n) };
  }
}

const ctx = { JSZip, DOMParser: MiniDOMParser, TextDecoder, Blob, console };
ctx.window = ctx;
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "engine.js"), "utf8"), ctx);
const DocDiff = ctx.DocDiff;

async function extract(name, bytes) {
  const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  const rec = await DocDiff.extractFile({ name, arrayBuffer: async () => buf });
  return Array.from(rec.paras);
}
const fixture = (name) => extract(name, fs.readFileSync(path.join(__dirname, "fixtures", name)));

async function docx(body) {
  const zip = new JSZip();
  zip.file("word/document.xml", `<w:document xmlns:w="urn:w"><w:body>${body}</w:body></w:document>`);
  return extract("t.docx", await zip.generateAsync({ type: "uint8array" }));
}
const P = (t) => `<w:p><w:r><w:t>${t}</w:t></w:r></w:p>`;

// 手工拼一个最小的 .doc：paras 为 [文字(含结束符), 属性]，属性可为 cell / row。
function miniDoc(paras, { footer = "", compressed = false, withProps = true } = {}) {
  const main = paras.map((p) => p[0]).join("");
  const all = main + footer;
  const width = compressed ? 1 : 2;
  const word = Buffer.alloc(4096);
  const table = Buffer.alloc(4096);
  const textAt = 1024;
  const fkp = 3072;
  word.writeUInt16LE(0xa5ec, 0);
  word.writeUInt16LE(0xc1, 2);
  word.writeUInt16LE(0x0804, 6);
  word.writeUInt16LE(14, 32);
  word.writeUInt16LE(22, 62);
  word.writeUInt32LE(main.length, 0x4c);
  word.writeUInt32LE(footer.length, 0x54);
  word.writeUInt16LE(93, 152);
  word.write(all, textAt, compressed ? "latin1" : "utf16le");
  const fib = (i, fc, lcb) => {
    word.writeUInt32LE(fc, 154 + i * 8);
    word.writeUInt32LE(lcb, 158 + i * 8);
  };
  // Clx：一个片段
  table[0] = 2;
  table.writeUInt32LE(16, 1);
  table.writeUInt32LE(all.length, 9);
  table.writeUInt32LE(compressed ? (textAt * 2) | 0x40000000 : textAt, 15);
  fib(33, 0, 21);
  if (withProps) {
    const list = footer ? paras.concat([[footer]]) : paras;
    const sprms = { cell: [0x16, 0x24, 1], row: [0x16, 0x24, 1, 0x17, 0x24, 1] };
    let fc = textAt;
    let slot = 480;
    word.writeUInt32LE(fc, fkp);
    list.forEach(([t, kind], i) => {
      fc += t.length * width;
      word.writeUInt32LE(fc, fkp + 4 * (i + 1));
      const s = sprms[kind] || [];
      const len = 2 + s.length;
      slot -= 12;
      word[fkp + slot] = Math.ceil((len + 1) / 2);
      Buffer.from(s).copy(word, fkp + slot + 3);
      word[fkp + 4 * (list.length + 1) + 13 * i] = slot / 2;
    });
    word[fkp + 511] = list.length;
    table.writeUInt32LE(textAt, 64);
    table.writeUInt32LE(fc, 68);
    table.writeUInt32LE(fkp / 512, 72);
    fib(13, 64, 12);
  }
  // 复合文档容器：扇区 0 FAT，1 目录，2-9 WordDocument，10-17 0Table
  const out = Buffer.alloc(512 * 19);
  Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]).copy(out);
  out.writeUInt16LE(9, 0x1e);
  out.writeUInt16LE(6, 0x20);
  out.writeUInt32LE(1, 0x30);
  out.writeUInt32LE(4096, 0x38);
  out.fill(0xff, 0x3c, 0x48);
  out.fill(0xff, 0x4c, 0x200);
  out.writeUInt32LE(0, 0x4c);
  out.fill(0xff, 512, 1024);
  const fat = (i, v) => out.writeUInt32LE(v, 512 + 4 * i);
  fat(0, 0xfffffffd);
  fat(1, 0xfffffffe);
  for (let i = 2; i < 18; i++) fat(i, i === 9 || i === 17 ? 0xfffffffe : i + 1);
  [["Root Entry", 5, 0xfffffffe, 0], ["WordDocument", 2, 2, 4096], ["0Table", 2, 10, 4096]].forEach(([n, type, start, size], i) => {
    const at = 1024 + 128 * i;
    out.write(n, at, "utf16le");
    out.writeUInt16LE((n.length + 1) * 2, at + 64);
    out[at + 66] = type;
    out.writeUInt32LE(start, at + 116);
    out.writeUInt32LE(size, at + 120);
  });
  word.copy(out, 512 * 3);
  table.copy(out, 512 * 11);
  return extract("t.doc", out);
}

const EXPECTED = [
  "示例产品说明",
  "第一行\n第二行",
  "基本信息",
  "名称 | 示例一号 | 编号 A100",
  "费用 | 管理费 | 0.50%",
  "托管费 | 0.10%",
  "备注",
  "末尾单元格",
  "说明 | 第一段说明文字。 第二段说明文字。 第三段\n换行后",
  "嵌套 | 嵌套前 内表甲 | 内表乙 嵌套后",
  "表格之后的正文。",
  "单列表格第一段。 单列表格第二段。",
  "单列第二行",
  "结束。",
];
const PAIRS = [["doc", "docx"], ["docx", "doc"], ["doc", "doc"], ["docx", "docx"]];

test("合并、空白、多段落和嵌套单元格在两种格式下输出一致", async () => {
  assert.deepEqual(await fixture("tables.docx"), EXPECTED);
  assert.deepEqual(await fixture("tables.doc"), EXPECTED);
});

for (const [l, r] of PAIRS) {
  test(`${l} 对比 ${r}：内容相同无差异，内容不同照常报告`, async () => {
    const left = await fixture(`tables.${l}`);
    const same = DocDiff.compareTexts(left, await fixture(`tables.${r}`));
    assert.equal(same.counts.all, 0);
    assert.equal(same.similarity, 100);

    const diff = DocDiff.compareTexts(left, await fixture(`tables-changed.${r}`));
    assert.equal(diff.counts.all, 1);
    assert.equal(diff.changes[0].kind, "modify");
    assert.equal(diff.changes[0].left_para, 4);
    assert.equal(diff.changes[0].old_text, "50");
    assert.equal(diff.changes[0].new_text, "80");
  });
}

test(".doc 不把页眉页脚算进正文，并保留域的结果", async () => {
  const got = await miniDoc(
    [["正文\x13 PAGE \x141\x15\r"], ["甲\r乙\x07", "cell"], ["\x07", "cell"], ["丙\x07", "cell"], ["\x07", "row"], ["结尾\r"]],
    { footer: "第1页\r" }
  );
  assert.deepEqual(got, ["正文1", "甲 乙 | 丙", "结尾"]);
});

test(".doc 的单字节片段按单字节解码", async () => {
  const got = await miniDoc([["caf\xe9 ok\r"], ["a\x07", "cell"], ["b\x07", "cell"], ["\x07", "row"]], { compressed: true });
  assert.deepEqual(got, ["café ok", "a | b"]);
});

test("缺少段落属性的 .doc 仍能按行输出", async () => {
  const got = await miniDoc([["甲\x07乙\x07\x07丙\x07丁\x07\x07结尾\r"]], { withProps: false });
  assert.deepEqual(got, ["甲 | 乙", "丙 | 丁", "结尾"]);
});

test(".docx 读取 w:cr 换行和内容控件里的表格行", async () => {
  const sdt = (x) => `<w:sdt><w:sdtContent>${x}</w:sdtContent></w:sdt>`;
  const got = await docx(
    "<w:p><w:r><w:t>上</w:t><w:cr/><w:t>下</w:t></w:r></w:p>" +
      `<w:tbl>${sdt(`<w:tr><w:tc>${P("甲")}</w:tc>${sdt(`<w:tc>${P("乙")}</w:tc>`)}</w:tr>`)}</w:tbl>`
  );
  assert.deepEqual(got, ["上\n下", "甲 | 乙"]);
});

test("文字相同、分段不同不算差异", () => {
  const a = ["开头", "第一句话。\n第二句话。", "第三句", "第四句", "结尾"];
  const b = ["开头", "第一句话。", "第二句话。", "第三句第四句", "结尾"];
  for (const [l, r] of [[a, b], [b, a]]) {
    const res = DocDiff.compareTexts(l, r);
    assert.equal(res.counts.all, 0);
    assert.equal(res.similarity, 100);
    for (const v of [...res.left, ...res.right]) assert.equal(v.kind, "equal");
  }
  const res = DocDiff.compareTexts(["注册资本一亿元", ...a], ["注册资本二亿元", ...b]);
  assert.equal(res.counts.all, 1);
  assert.equal(res.changes[0].kind, "modify");
});

test("分段不同且有真实改动时仍报告差异", () => {
  const res = DocDiff.compareTexts(["第一句话。\n第二句话。"], ["第一句话。", "第二句改了。"]);
  assert.ok(res.counts.all > 0);
});

test("示例对比仍能识别各类差异", () => {
  const { counts } = DocDiff.compareTexts(DocDiff.DEMO_LEFT, DocDiff.DEMO_RIGHT);
  assert.ok(counts.insert > 0 && counts.modify > 0 && counts.move > 0);
});
