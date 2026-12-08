create extension if not exists vector with schema extensions;

create table if not exists public.conversations (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade default auth.uid(),
  title text not null default 'New conversation',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.documents (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  conversation_id uuid not null references public.conversations(id) on delete cascade,
  file_name text not null,
  storage_path text not null unique,
  content_type text not null,
  size_bytes bigint not null check (size_bytes > 0),
  status text not null default 'processing' check (status in ('processing', 'ready', 'failed')),
  error_message text,
  created_at timestamptz not null default now()
);

create index if not exists documents_conversation_idx
  on public.documents (conversation_id, created_at desc);

create table if not exists public.document_chunks (
  id uuid primary key default gen_random_uuid(),
  document_id uuid not null references public.documents(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  chunk_index integer not null,
  page_number integer,
  content text not null,
  embedding extensions.vector(768) not null,
  created_at timestamptz not null default now(),
  unique (document_id, chunk_index)
);

create index if not exists document_chunks_document_idx
  on public.document_chunks (document_id, chunk_index);

create index if not exists document_chunks_embedding_idx
  on public.document_chunks using hnsw (embedding extensions.vector_cosine_ops);

create table if not exists public.messages (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references public.conversations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  document_id uuid references public.documents(id) on delete set null,
  role text not null check (role in ('user', 'assistant')),
  content text not null,
  citations jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists messages_conversation_idx
  on public.messages (conversation_id, created_at);

alter table public.conversations enable row level security;
alter table public.documents enable row level security;
alter table public.document_chunks enable row level security;
alter table public.messages enable row level security;

drop policy if exists "Users read own conversations" on public.conversations;
create policy "Users read own conversations"
  on public.conversations for select to authenticated
  using ((select auth.uid()) = user_id);
drop policy if exists "Users create own conversations" on public.conversations;
create policy "Users create own conversations"
  on public.conversations for insert to authenticated
  with check ((select auth.uid()) = user_id);
drop policy if exists "Users update own conversations" on public.conversations;
create policy "Users update own conversations"
  on public.conversations for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);
drop policy if exists "Users delete own conversations" on public.conversations;
create policy "Users delete own conversations"
  on public.conversations for delete to authenticated
  using ((select auth.uid()) = user_id);

drop policy if exists "Users read own documents" on public.documents;
create policy "Users read own documents"
  on public.documents for select to authenticated
  using ((select auth.uid()) = user_id);

drop policy if exists "Users read own messages" on public.messages;
create policy "Users read own messages"
  on public.messages for select to authenticated
  using ((select auth.uid()) = user_id);

grant select, insert, update, delete on public.conversations to authenticated;
grant select on public.documents, public.messages to authenticated;

drop policy if exists "Users read own document chunks" on public.document_chunks;
create policy "Users read own document chunks"
  on public.document_chunks for select to authenticated
  using ((select auth.uid()) = user_id);

create or replace function public.match_document_chunks(
  p_query_embedding extensions.vector(768),
  p_document_id uuid,
  p_user_id uuid,
  p_match_count integer default 6
)
returns table (
  id uuid,
  content text,
  page_number integer,
  chunk_index integer,
  similarity double precision
)
language sql
stable
set search_path = public, extensions
as $$
  select
    chunks.id,
    chunks.content,
    chunks.page_number,
    chunks.chunk_index,
    1 - (chunks.embedding <=> p_query_embedding) as similarity
  from public.document_chunks as chunks
  where chunks.document_id = p_document_id
    and chunks.user_id = p_user_id
  order by chunks.embedding <=> p_query_embedding
  limit greatest(1, least(coalesce(p_match_count, 6), 10));
$$;

revoke all on function public.match_document_chunks(extensions.vector, uuid, uuid, integer) from public, anon, authenticated;
grant execute on function public.match_document_chunks(extensions.vector, uuid, uuid, integer) to service_role;

drop policy if exists "Users upload files to their own folder" on storage.objects;
create policy "Users upload files to their own folder"
  on storage.objects for insert to authenticated
  with check (
    bucket_id = 'documents'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );
drop policy if exists "Users read files from their own folder" on storage.objects;
create policy "Users read files from their own folder"
  on storage.objects for select to authenticated
  using (
    bucket_id = 'documents'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );
drop policy if exists "Users update files in their own folder" on storage.objects;
create policy "Users update files in their own folder"
  on storage.objects for update to authenticated
  using (
    bucket_id = 'documents'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  )
  with check (
    bucket_id = 'documents'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );
drop policy if exists "Users delete files from their own folder" on storage.objects;
create policy "Users delete files from their own folder"
  on storage.objects for delete to authenticated
  using (
    bucket_id = 'documents'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );

do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'messages'
  ) then
    alter publication supabase_realtime add table public.messages;
  end if;
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'documents'
  ) then
    alter publication supabase_realtime add table public.documents;
  end if;
end;
$$;
