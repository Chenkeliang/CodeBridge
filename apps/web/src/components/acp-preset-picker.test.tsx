// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { AcpPresetPicker } from "./acp-preset-picker";
const request = vi.hoisted(()=>vi.fn());
vi.mock("@/lib/api",()=>({request}));
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const host=document.createElement("div");
afterEach(()=>vi.clearAllMocks());
it("discovers on expansion, distinguishes installed from usable and falls back to manual registration",async()=>{
  const root=createRoot(host);
  await act(async()=>root.render(<AcpPresetPicker busy={false} refresh={()=>{}}/>));
  expect(request).not.toHaveBeenCalled();
  request.mockResolvedValueOnce({presets:[
    {id:"a",name:"A",command:"a",args:[],found:false},
    {id:"b",name:"B",command:"b",args:["--acp"],found:true}
  ]});
  await act(async()=>{
    const element=host.querySelector("details")!;
    element.open=true;
    element.dispatchEvent(new Event("toggle"));
  });
  expect(request).toHaveBeenCalledWith("/v1/acp/presets");
  expect(host.textContent).toContain('acp register acp-b --preset b --cwd "$PWD"');
  expect(host.textContent).toContain("另行检测");
  request.mockResolvedValueOnce({presets:[{id:"b", found:true}]}).mockResolvedValue({presets:[{id:"x;echo",found:true}]});
  await act(async()=>Array.from(host.querySelectorAll("button")).find(b=>b.textContent==="重新查找")!.click());
  expect(host.textContent).toContain("自定义启动程序");
  await act(async()=>Array.from(host.querySelectorAll("button")).find(b=>b.textContent==="重新查找")!.click());
  expect(host.textContent).not.toContain("x;echo");
  expect(host.textContent).toContain("仍可自定义登记");
  await act(async()=>root.unmount());
});
