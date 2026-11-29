-- EnvoyExtensionPolicy: Degraded when a Gateway rejects it, Healthy before any status:
-- Envoy Gateway writes none until a target route exists, and grafana-config (addons
-- wave 8) targets the route kube-prometheus-stack creates at wave 9, so waiting would deadlock.
hs = {}
hs.status = "Healthy"
hs.message = "Waiting for a target route (non-blocking)"
local generation = nil
if obj.metadata ~= nil then
  generation = obj.metadata.generation
end
if obj.status == nil or obj.status.ancestors == nil or #obj.status.ancestors == 0 then
  return hs
end
local accepted = 0
local stale = 0
for _, ancestor in ipairs(obj.status.ancestors) do
  local name = ""
  if ancestor.ancestorRef ~= nil and ancestor.ancestorRef.name ~= nil then
    name = ancestor.ancestorRef.name
  end
  if ancestor.conditions ~= nil then
    for _, condition in ipairs(ancestor.conditions) do
      if condition.type == "Accepted" then
        local current = generation == nil or condition.observedGeneration == nil or condition.observedGeneration == generation
        if not current then
          stale = stale + 1
        elseif condition.status == "False" then
          hs.status = "Degraded"
          hs.message = "Gateway " .. name .. ": Accepted is False"
          if condition.message ~= nil and condition.message ~= "" then
            hs.message = hs.message .. ": " .. condition.message
          end
          return hs
        elseif condition.status == "True" then
          accepted = accepted + 1
        end
      end
    end
  end
end
if accepted > 0 then
  hs.message = "Accepted by " .. accepted .. " Gateway(s)"
elseif stale > 0 then
  hs.status = "Progressing"
  hs.message = "Waiting for Envoy Gateway to observe generation " .. tostring(generation)
end
return hs
