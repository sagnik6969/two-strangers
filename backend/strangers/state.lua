-- Atomic state transitions for a single Redis primary. No message is stored here.
-- ARGV: action, namespace, session TTL, worker TTL, reservation seconds, JSON payload.
-- Redis TIME keeps all lease decisions on the same clock.
local action, prefix = ARGV[1], ARGV[2]
local session_ttl, worker_ttl, reservation_seconds = tonumber(ARGV[3]), tonumber(ARGV[4]), tonumber(ARGV[5])
local input = cjson.decode(ARGV[6])
local clock = redis.call('TIME')
local now = tonumber(clock[1]) + tonumber(clock[2]) / 1000000
local waiting, leases, sessions = prefix .. 'waiting', prefix .. 'leases', prefix .. 'sessions'

local function session_key(id) return prefix .. 'session:' .. id end
local function worker_key(id) return prefix .. 'worker:' .. id end
local function get(id, field) return redis.call('HGET', session_key(id), field) end

-- A worker heartbeat and a session lease must both be valid.
local function alive(id)
    local worker = get(id, 'worker')
    local deadline = redis.call('ZSCORE', sessions, id)
    return worker and deadline and tonumber(deadline) > now and redis.call('EXISTS', worker_key(worker)) == 1
end

local function notify(id, event)
    local worker = get(id, 'worker')
    if worker then
        event.target = id
        return redis.call('PUBLISH', prefix .. 'events:' .. worker, cjson.encode(event))
    end
    return 0
end

local function clear_pair(id)
    redis.call('HDEL', session_key(id), 'peer', 'match', 'claim', 'ready')
end

local function set_status(id, status)
    clear_pair(id)
    redis.call('HSET', session_key(id), 'status', status)
    redis.call('SREM', waiting, id)
    if status == 'waiting' then redis.call('SADD', waiting, id) end
end

-- Leaving a reservation requeues its partner; leaving an active chat ends it.
-- Reciprocal match checks fence off delayed operations from old conversations.
local function leave(id, status)
    local old_status, peer, match = get(id, 'status'), get(id, 'peer'), get(id, 'match')
    if peer and match and get(peer, 'match') == match and get(peer, 'peer') == id then
        set_status(peer, old_status == 'reserved' and 'waiting' or 'idle')
        notify(peer, {type='sync'})
    end
    if match then
        redis.call('DEL', prefix .. 'reservation:' .. match)
        redis.call('ZREM', leases, 'match:' .. match)
    end
    redis.call('SREM', waiting, id)
    if status == 'deleted' then
        redis.call('DEL', session_key(id))
        redis.call('ZREM', sessions, id)
    elseif redis.call('EXISTS', session_key(id)) == 1 then
        set_status(id, status)
    end
end

local function refresh(id)
    redis.call('ZADD', sessions, now + session_ttl, id)
    -- Keep metadata beyond its lease so cleanup can still notify the partner.
    redis.call('EXPIRE', session_key(id), session_ttl * 2)
end

if action == 'heartbeat' then
    if not input.initial and redis.call('EXISTS', worker_key(input.worker)) == 0 then return 0 end
    redis.call('SET', worker_key(input.worker), '1', 'EX', worker_ttl)
    for _, id in ipairs(input.ids) do
        if get(id, 'worker') == input.worker then
            local deadline = redis.call('ZSCORE', sessions, id)
            if deadline and tonumber(deadline) > now then refresh(id) end
        end
    end
    return 1
end

if action == 'join' then
    redis.call('HSET', session_key(input.id), 'worker', input.worker, 'status', 'waiting')
    refresh(input.id)
    redis.call('SADD', waiting, input.id)
    return 1
end

if action == 'leave' then
    leave(input.id, input.status)
    return 1
end

if action == 'inspect' then
    if not alive(input.id) then
        leave(input.id, 'deleted')
        return '{}'
    end
    local peer = get(input.id, 'peer')
    local status, claim, match = get(input.id, 'status'), get(input.id, 'claim'), get(input.id, 'match')
    if status == 'claimed' and claim and redis.call('EXISTS', prefix .. 'claim:' .. claim) == 0 then
        set_status(input.id, 'waiting')
    elseif status == 'reserved' and match and redis.call('EXISTS', prefix .. 'reservation:' .. match) == 0 then
        leave(input.id, 'waiting')
        peer = false
    end
    if peer and (not alive(peer) or get(peer, 'peer') ~= input.id or get(peer, 'match') ~= get(input.id, 'match')) then
        leave(input.id, get(input.id, 'status') == 'reserved' and 'waiting' or 'idle')
    end
    local values, result = redis.call('HGETALL', session_key(input.id)), {}
    for i=1,#values,2 do result[values[i]] = values[i+1] end
    return cjson.encode(result)
end

if action == 'claim' then
    if redis.call('SCARD', waiting) < 2 then return '[]' end
    local candidates, selected = redis.call('SPOP', waiting, input.limit), {}
    for _, id in ipairs(candidates) do
        if get(id, 'status') == 'waiting' and alive(id) then
            table.insert(selected, id)
        elseif not alive(id) then
            leave(id, 'deleted')
        end
    end
    if #selected % 2 == 1 then redis.call('SADD', waiting, table.remove(selected)) end
    if #selected > 0 then
        local key = prefix .. 'claim:' .. input.claim
        redis.call('SET', key, cjson.encode(selected), 'EX', session_ttl * 2)
        redis.call('ZADD', leases, now + reservation_seconds, 'claim:' .. input.claim)
        for _, id in ipairs(selected) do
            redis.call('HSET', session_key(id), 'status', 'claimed', 'claim', input.claim)
        end
    end
    return cjson.encode(selected)
end

if action == 'reserve' then
    local a, b = input.a, input.b
    local deadline = redis.call('ZSCORE', leases, 'claim:' .. input.claim)
    if not deadline or tonumber(deadline) <= now or a == b then return 0 end
    for _, id in ipairs({a,b}) do
        if not alive(id) or get(id, 'status') ~= 'claimed' or get(id, 'claim') ~= input.claim then return 0 end
    end
    for _, pair in ipairs({{a,b},{b,a}}) do
        clear_pair(pair[1])
        redis.call('HSET', session_key(pair[1]), 'status', 'reserved', 'peer', pair[2], 'match', input.match)
    end
    redis.call('SET', prefix .. 'reservation:' .. input.match, cjson.encode({a,b}), 'EX', session_ttl * 2)
    redis.call('ZADD', leases, now + reservation_seconds, 'match:' .. input.match)
    notify(a, {type='sync'})
    notify(b, {type='sync'})
    return 1
end

if action == 'confirm' then
    local id, match = input.id, input.match
    local peer, deadline = get(id, 'peer'), redis.call('ZSCORE', leases, 'match:' .. match)
    if not deadline or tonumber(deadline) <= now or not peer then return 0 end
    if not alive(id) or not alive(peer) then return 0 end
    if get(id, 'status') ~= 'reserved' or get(peer, 'status') ~= 'reserved' then return 0 end
    if get(id, 'match') ~= match or get(peer, 'match') ~= match or get(peer, 'peer') ~= id then return 0 end
    redis.call('HSET', session_key(id), 'ready', '1')
    if get(peer, 'ready') == '1' then
        for _, member in ipairs({id, peer}) do
            redis.call('HSET', session_key(member), 'status', 'active')
            redis.call('HDEL', session_key(member), 'ready')
            notify(member, {type='sync'})
        end
        redis.call('DEL', prefix .. 'reservation:' .. match)
        redis.call('ZREM', leases, 'match:' .. match)
        return 1
    end
    return 0
end

if action == 'relay' then
    local id, peer = input.id, get(input.id, 'peer')
    if not peer or not alive(id) or not alive(peer) then return 0 end
    if get(id, 'status') ~= 'active' or get(peer, 'status') ~= 'active' then return 0 end
    if get(id, 'match') ~= input.match or get(peer, 'match') ~= input.match or get(peer, 'peer') ~= id then return 0 end
    input.event.match_id = input.match
    return notify(peer, input.event)
end

-- Return only members still owned by this claim or unconfirmed reservation.
local function release_lease(lease)
    local kind, id = string.match(lease, '^(%w+):(.+)$')
    local key = prefix .. (kind == 'claim' and 'claim:' or 'reservation:') .. id
    local raw = redis.call('GET', key)
    if raw then
        for _, member in ipairs(cjson.decode(raw)) do
            local field, status = kind == 'claim' and 'claim' or 'match', kind == 'claim' and 'claimed' or 'reserved'
            if get(member, field) == id and get(member, 'status') == status then
                if alive(member) then
                    set_status(member, 'waiting')
                    notify(member, {type='sync'})
                else
                    leave(member, 'deleted')
                end
            end
        end
    end
    redis.call('DEL', key)
    redis.call('ZREM', leases, lease)
end

if action == 'finish_claim' then
    release_lease('claim:' .. input.claim)
    return 1
end

if action == 'recover' then
    -- Only bounded batches are processed so recovery never monopolizes Redis.
    local expired = redis.call('ZRANGEBYSCORE', leases, '-inf', now, 'LIMIT', 0, input.limit)
    for _, lease in ipairs(expired) do
        release_lease(lease)
    end
    local dead = redis.call('ZRANGEBYSCORE', sessions, '-inf', now, 'LIMIT', 0, input.limit)
    for _, id in ipairs(dead) do leave(id, 'deleted') end
    return #expired + #dead
end

return redis.error_reply('unknown state action')
