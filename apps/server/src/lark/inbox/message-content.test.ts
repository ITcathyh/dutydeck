import { describe, expect, it, vi } from 'vitest';
import { parseLarkMessageContent } from './message-content.js';

describe('parseLarkMessageContent', () => {
  it('collects actual Markdown image keys, ignoring code, escaped images and URLs', async () => {
    const content = ['![图](img_v3_valid)', '`![示例](img_v3_inline)`',
      '```md\n![示例](img_v3_fenced)\n```', '\\![转义](img_v3_escaped)',
      '[链接](img_v3_link)', '![远程](https://example.com/a.png)', '![重复](img_v3_valid)'].join('\n\n');
    const parsed = await parseLarkMessageContent('interactive', JSON.stringify({ elements: [{ tag: 'markdown', content }] }));
    expect(parsed.resources).toEqual([{ key: 'img_v3_valid', type: 'image', label: '卡片图片 1', fromCard: true }]);
  });

  it('shares the four-image budget and deduplication between Markdown and structural images', async () => {
    const parsed = await parseLarkMessageContent('interactive', JSON.stringify({ json_card: JSON.stringify({ body: { elements: [
      { tag: 'markdown', property: { content: '![one](img_v3_one) ![two](img_v3_two)' } },
      { tag: 'img', property: { img_key: 'img_v3_one' } },
      { tag: 'img', img_key: 'img_v3_three' },
      { tag: 'div', text: { tag: 'lark_md', content: '![four](img_v3_four) ![five](img_v3_five)' } },
      { tag: 'img', image_key: 'img_v3_five' }
    ] } }) }));
    expect(parsed.resources.map(resource => resource.key)).toEqual(['img_v3_one', 'img_v3_two', 'img_v3_three', 'img_v3_four']);
    expect(parsed.resources.every(resource => resource.fromCard)).toBe(true);
    expect(parsed.text).toContain('还有 1 张图片未读取');
  });

  it('converts a Feishu post into readable text without leaking protocol JSON', async () => {
    const content = JSON.stringify({
      title: '',
      content: [[{ tag: 'text', text: '旧格式内容' }]],
      content_v2: [[
        { tag: 'text', text: '切到 ' },
        { tag: 'text', text: 'feat/dutydeck-migration' },
        { tag: 'text', text: ' 并 push 当前代码' }
      ]]
    });
    expect(await parseLarkMessageContent('post', content)).toEqual({
      text: '切到 feat/dutydeck-migration 并 push 当前代码',
      resources: []
    });
  });

  it('supports localized posts, links, images, and files', async () => {
    const content = JSON.stringify({ zh_cn: { title: '需求', content: [
      [{ tag: 'text', text: '参考 ' }, { tag: 'a', text: '说明', href: 'https://example.com' }],
      [{ tag: 'img', image_key: 'img_1' }, { tag: 'file', file_key: 'file_1', file_name: 'spec.pdf' }]
    ] } });
    expect(await parseLarkMessageContent('post', content)).toEqual({
      text: '需求\n\n参考 说明 (https://example.com)\n\n[图片][文件「spec.pdf」]',
      resources: [
        { key: 'img_1', type: 'image', label: '图片' },
        { key: 'file_1', type: 'file', label: '文件「spec.pdf」', fileName: 'spec.pdf' }
      ]
    });
  });

  it('extracts standalone image and file resources without exposing JSON', async () => {
    expect((await parseLarkMessageContent('image', '{"image_key":"img_1"}')).text).toBe('[图片]');
    expect(await parseLarkMessageContent('file', '{"file_key":"file_1","file_name":"brief.docx"}')).toMatchObject({
      text: '[文件「brief.docx」]', resources: [{ key: 'file_1', type: 'file', fileName: 'brief.docx' }]
    });
  });

  it('extracts readable Agent output from Card JSON 2.0 messages', async () => {
    const content = JSON.stringify({
      schema: '2.0', header: { title: { tag: 'plain_text', content: '✅ Peer Agent 已完成' }, subtitle: { tag: 'plain_text', content: '接口检查' } },
      body: { elements: [{ tag: 'markdown', content: '**结论：** 接口正常。' }] }
    });
    expect(await parseLarkMessageContent('interactive', content)).toEqual({
      text: '✅ Peer Agent 已完成\n\n接口检查\n\n**结论：** 接口正常。', resources: []
    });
  });

  it('extracts readable text from the raw_card_content wrapper returned by the message list API', async () => {
    const jsonCard = JSON.stringify({
      schema: '2.0',
      header: { property: {
        title: { tag: 'plain_text', property: { content: '✅ Peer Agent 已完成' } },
        subtitle: { tag: 'plain_text', property: { content: '协作回复' } }
      } },
      body: { property: { elements: [
        { tag: 'markdown', property: { elements: [
          { tag: 'plain_text', property: { content: 'pong' } },
          { tag: 'br', property: {} },
          { tag: 'link', property: { content: '详情', url: { url: 'https://example.com/task' } } }
        ] } }
      ] } }
    });
    const content = JSON.stringify({ json_card: jsonCard, card_schema: 2 });

    expect(await parseLarkMessageContent('interactive', content)).toEqual({
      text: '✅ Peer Agent 已完成\n\n协作回复\n\npong\n详情 (https://example.com/task)',
      resources: []
    });
  });

  it('expands merge_forward messages by fetching and parsing forwarded children', async () => {
    const fetchMessageItems = vi.fn(async () => [
      { messageId: 'om_parent', messageType: 'merge_forward', content: '"Merged and Forwarded Message"' },
      { messageId: 'om_child1', messageType: 'text', content: JSON.stringify({ text: '第一条转发内容' }), sender: { name: '张三' } },
      { messageId: 'om_child2', messageType: 'text', content: JSON.stringify({ text: '第二条转发内容' }), sender: { name: '李四' } }
    ]);
    const result = await parseLarkMessageContent('merge_forward', '"Merged and Forwarded Message"', {
      messageId: 'om_parent',
      fetchMessageItems
    });
    expect(fetchMessageItems).toHaveBeenCalledWith('om_parent');
    expect(result.text).toBe('张三: 第一条转发内容\n\n李四: 第二条转发内容');
    expect(result.resources).toEqual([]);
  });

  it('falls back gracefully when merge_forward has no fetcher or messageId', async () => {
    const withoutFetcher = await parseLarkMessageContent('merge_forward', '"Merged and Forwarded Message"');
    expect(withoutFetcher.text).toContain('合并转发');
    const withoutMessageId = await parseLarkMessageContent('merge_forward', '"Merged and Forwarded Message"', { fetchMessageItems: async () => [] });
    expect(withoutMessageId.text).toContain('合并转发');
  });

  describe('富文本消息顶层 files[] 附件提取与去重', () => {
    it('支持平铺 content 与顶层 files[] 附件', async () => {
      const content = JSON.stringify({
        title: '',
        content: [[{ tag: 'text', text: '请查看平铺附件说明' }]],
        files: [{ file_key: 'file_flat_1', file_name: 'manual.pdf' }]
      });
      const result = await parseLarkMessageContent('post', content);
      expect(result.text).toBe('请查看平铺附件说明\n\n[文件「manual.pdf」]');
      expect(result.resources).toEqual([
        { key: 'file_flat_1', type: 'file', label: '文件「manual.pdf」', fileName: 'manual.pdf' }
      ]);
    });

    it('支持本地化 zh_cn/en_us 与 content_v2 及顶层 files[]', async () => {
      const contentZh = JSON.stringify({
        zh_cn: {
          title: '项目需求',
          content: [[{ tag: 'text', text: '详见附件文档' }]]
        },
        files: [{ file_key: 'file_zh_1', file_name: 'brief.docx' }]
      });
      const resultZh = await parseLarkMessageContent('post', contentZh);
      expect(resultZh.text).toBe('项目需求\n\n详见附件文档\n\n[文件「brief.docx」]');
      expect(resultZh.resources).toEqual([
        { key: 'file_zh_1', type: 'file', label: '文件「brief.docx」', fileName: 'brief.docx' }
      ]);

      const contentEn = JSON.stringify({
        en_us: {
          title: 'Specs',
          content_v2: [[{ tag: 'text', text: 'See attached spec' }]]
        },
        files: [{ file_key: 'file_en_1', file_name: 'spec.pdf' }]
      });
      const resultEn = await parseLarkMessageContent('rich_text', contentEn);
      expect(resultEn.text).toBe('Specs\n\nSee attached spec\n\n[文件「spec.pdf」]');
      expect(resultEn.resources).toEqual([
        { key: 'file_en_1', type: 'file', label: '文件「spec.pdf」', fileName: 'spec.pdf' }
      ]);
    });

    it('正文 inline 附件与顶层 files[] 存在同 key 时去重，仅留一份', async () => {
      const content = JSON.stringify({
        content: [[
          { tag: 'text', text: '正文提及：' },
          { tag: 'file', file_key: 'file_dup_1', file_name: 'dup.pdf' }
        ]],
        files: [
          { file_key: 'file_dup_1', file_name: 'dup.pdf' },
          { file_key: 'file_unique_2', file_name: 'unique.xlsx' }
        ]
      });
      const result = await parseLarkMessageContent('post', content);
      expect(result.text).toBe('正文提及：[文件「dup.pdf」]\n\n[文件「unique.xlsx」]');
      expect(result.resources).toEqual([
        { key: 'file_dup_1', type: 'file', label: '文件「dup.pdf」', fileName: 'dup.pdf' },
        { key: 'file_unique_2', type: 'file', label: '文件「unique.xlsx」', fileName: 'unique.xlsx' }
      ]);
    });

    it('附件 only 消息正文为空时，保留附件 marker 保证文本非空', async () => {
      const content = JSON.stringify({
        title: '',
        content: [],
        files: [{ file_key: 'file_only_1', file_name: 'only.xlsx' }]
      });
      const result = await parseLarkMessageContent('post', content);
      expect(result.text).toBe('[文件「only.xlsx」]');
      expect(result.resources).toEqual([
        { key: 'file_only_1', type: 'file', label: '文件「only.xlsx」', fileName: 'only.xlsx' }
      ]);
    });

    it('安全过滤顶层 files[] 中的畸形 descriptor（null/缺key/非对象等）', async () => {
      const content = JSON.stringify({
        content: [[{ tag: 'text', text: '测试畸形描述' }]],
        files: [
          null,
          undefined,
          'not_an_object',
          {},
          { file_name: 'missing_key.pdf' },
          { file_key: '' },
          { file_key: '   ' },
          { file_key: 'file_valid_key', file_name: 'valid.pdf' }
        ]
      });
      const result = await parseLarkMessageContent('post', content);
      expect(result.text).toBe('测试畸形描述\n\n[文件「valid.pdf」]');
      expect(result.resources).toEqual([
        { key: 'file_valid_key', type: 'file', label: '文件「valid.pdf」', fileName: 'valid.pdf' }
      ]);
    });
  });
});

describe('转发卡片里的图片', () => {
  it('把卡片 1.0 里的 img_key 作为图片资源交给下载流程，并按 key 去重', async () => {
    const content = JSON.stringify({
      header: { title: { tag: 'plain_text', content: 'Redis 告警' } },
      elements: [
        { tag: 'markdown', content: 'CPU 持续偏高' },
        { tag: 'img', img_key: 'img_v3_trend', alt: { tag: 'plain_text', content: '趋势图' } },
        { tag: 'column_set', columns: [{ tag: 'column', elements: [{ tag: 'img', img_key: 'img_v3_trend' }, { tag: 'img', img_key: 'img_v3_other' }] }] }
      ]
    });
    const result = await parseLarkMessageContent('interactive', content);
    expect(result.resources).toEqual([
      { key: 'img_v3_trend', type: 'image', label: '卡片图片 1', fromCard: true },
      { key: 'img_v3_other', type: 'image', label: '卡片图片 2', fromCard: true }
    ]);
    expect(result.text).toContain('Redis 告警');
    expect(result.text).toContain('[卡片图片 1] [卡片图片 2]');
  });

  it('json_card 形状（property.img_key）同样识别，每条消息最多 4 张并注明被略过的张数', async () => {
    const images = Array.from({ length: 6 }, (_, index) => ({ tag: 'img', property: { img_key: `img_${index}` } }));
    const content = JSON.stringify({ json_card: JSON.stringify({ schema: 2, body: { property: { elements: images } } }) });
    const result = await parseLarkMessageContent('interactive', content);
    expect(result.resources.map(resource => resource.key)).toEqual(['img_0', 'img_1', 'img_2', 'img_3']);
    expect(result.text).toContain('卡片里还有 2 张图片未读取');
  });

  describe('raw_card_content 交互卡片解析', () => {
    const rawCardSample = {
      json_card: JSON.stringify({
        header: {
          property: {
            title: { tag: 'plain_text', property: { content: 'demo.svc.file(canary) 内存占用过高' } }
          }
        },
        body: {
          property: {
            elements: [
              {
                tag: 'div',
                property: {
                  text: {
                    tag: 'markdown',
                    property: {
                      elements: [
                        { tag: 'plain_text', property: { content: 'PSM：demo.svc.file\n环境：canary\n' } },
                        { tag: 'plain_text', property: { content: '实例状态：已运行 3.23天  (CPU: 44.89% MEM: 60.18%)' } }
                      ]
                    }
                  }
                }
              },
              { tag: 'hr', property: {} },
              {
                tag: 'div',
                property: {
                  text: {
                    tag: 'markdown',
                    property: {
                      elements: [
                        { tag: 'plain_text', property: { content: '影响面：最近2分钟内该PSM一共有16个实例处于高负载状态\n分配同学：' } },
                        { tag: 'at', property: { userID: 'oncall-user@example.com' } },
                        { tag: 'plain_text', property: { content: '\n错误次数：16060次' } }
                      ]
                    }
                  }
                }
              },
              {
                tag: 'img',
                property: {
                  imageID: '109'
                }
              }
            ]
          }
        }
      }),
      json_attachment: {
        at_users: {
          'oncall-user@example.com': {
            content: '值班同学',
            user_id: '6544886015083938055'
          }
        },
        images: {
          '109': {
            origin_key: 'img_v3_0216d_88e45977-ce9e-4ed8-8e8f-70ead0aca01g'
          }
        }
      },
      card_schema: 1
    };

    it('解析 raw_card_content 卡片的 div 正文、替换 at 人名，并将 imageID 映射为真实卡片图片', async () => {
      const result = await parseLarkMessageContent('interactive', JSON.stringify(rawCardSample));
      expect(result.text).toContain('demo.svc.file(canary) 内存占用过高');
      expect(result.text).toContain('实例状态：已运行 3.23天  (CPU: 44.89% MEM: 60.18%)');
      expect(result.text).toContain('影响面：最近2分钟内该PSM一共有16个实例处于高负载状态');
      expect(result.text).toContain('错误次数：16060次');
      expect(result.text).toContain('@值班同学');
      expect(result.text).toContain('[卡片图片 1]');
      expect(result.text).not.toContain('卡片正文未能解析');
      expect(result.resources).toEqual([
        {
          key: 'img_v3_0216d_88e45977-ce9e-4ed8-8e8f-70ead0aca01g',
          type: 'image',
          label: '卡片图片 1',
          fromCard: true
        }
      ]);
    });

    it('at 节点在 at_users 换不到人名时保留 @ 加原 id，无任何标识时留空且不报错', async () => {
      const cardWithAt = {
        header: { title: { tag: 'plain_text', content: '测试 at' } },
        body: {
          elements: [
            {
              tag: 'div',
              property: {
                text: {
                  tag: 'markdown',
                  property: {
                    elements: [
                      { tag: 'plain_text', property: { content: '负责人：' } },
                      { tag: 'at', property: { userID: 'unknown_999' } },
                      { tag: 'plain_text', property: { content: '，协助：' } },
                      { tag: 'at', property: {} }
                    ]
                  }
                }
              }
            }
          ]
        }
      };
      const result = await parseLarkMessageContent('interactive', JSON.stringify(cardWithAt));
      expect(result.text).toContain('负责人：@unknown_999，协助：');
      expect(result.text).not.toContain('@@');
    });

    it('卡片本来就只有标题没有正文元素时，不添加正文未能解析提示', async () => {
      const onlyHeaderCard = {
        header: { property: { title: { tag: 'plain_text', property: { content: '纯标题告警' } } } }
      };
      const result = await parseLarkMessageContent('interactive', JSON.stringify({ json_card: JSON.stringify(onlyHeaderCard) }));
      expect(result.text).toBe('纯标题告警');
      expect(result.text).not.toContain('卡片正文未能解析');
    });

    it('正文元素存在但解析为空时，在结果末尾加一行（卡片正文未能解析，只读到标题）', async () => {
      const unparsedBodyCard = {
        header: {
          property: {
            title: { tag: 'plain_text', property: { content: '告警卡片' } }
          }
        },
        body: {
          property: {
            elements: [
              { tag: 'unknown_unsupported_widget', property: {} },
              { tag: 'hr', property: {} }
            ]
          }
        }
      };
      const result = await parseLarkMessageContent('interactive', JSON.stringify({ json_card: JSON.stringify(unparsedBodyCard) }));
      expect(result.text).toBe('告警卡片\n\n（卡片正文未能解析，只读到标题）');
    });

    it('解析顶层带 title 的简化形态告警卡片，首段为标题且正文与图片照旧', async () => {
      const alertSample = {
        title: 'demo.svc.file(canary) 内存占用过高',
        elements: [
          [
            { tag: 'text', text: 'PSM：demo.svc.file\n' },
            { tag: 'text', text: '实例状态：已运行 3.23天  (CPU: 44.89% MEM: 60.18%)' }
          ],
          [
            { tag: 'text', text: 'high_mem_usage' },
            { tag: 'img', image_key: 'img_v3_0216d_88e45977-ce9e-4ed8-8e8f-70ead0aca01g' }
          ]
        ]
      };
      const result = await parseLarkMessageContent('interactive', JSON.stringify(alertSample));
      const paragraphs = result.text.split('\n\n');
      expect(paragraphs[0]).toBe('demo.svc.file(canary) 内存占用过高');
      expect(result.text).toContain('实例状态：已运行 3.23天  (CPU: 44.89% MEM: 60.18%)');
      expect(result.text).toContain('high_mem_usage[图片]');
      expect(result.resources).toEqual([
        {
          key: 'img_v3_0216d_88e45977-ce9e-4ed8-8e8f-70ead0aca01g',
          type: 'image',
          label: '图片'
        }
      ]);
    });

    it('raw 形态只有标题和一个 img 节点时，只出标题和图片标记，不添加未能解析提示行', async () => {
      const imageOnlyCard = {
        json_card: JSON.stringify({
          header: {
            property: {
              title: { tag: 'plain_text', property: { content: '趋势告警' } }
            }
          },
          body: {
            property: {
              elements: [
                {
                  tag: 'img',
                  property: { imageID: 'img_trend_id' }
                }
              ]
            }
          }
        }),
        json_attachment: {
          images: {
            img_trend_id: { origin_key: 'img_v3_trend_key' }
          }
        }
      };
      const result = await parseLarkMessageContent('interactive', JSON.stringify(imageOnlyCard));
      expect(result.text).toBe('趋势告警\n\n[卡片图片 1]');
      expect(result.text).not.toContain('卡片正文未能解析');
      expect(result.resources).toEqual([
        {
          key: 'img_v3_trend_key',
          type: 'image',
          label: '卡片图片 1',
          fromCard: true
        }
      ]);
    });

    it('raw 2.0 正文包含 div 和 button 时，输出包含 div 文字且不包含按钮名', async () => {
      const cardWithButton = {
        json_card: JSON.stringify({
          body: {
            property: {
              elements: [
                {
                  tag: 'div',
                  property: {
                    text: {
                      tag: 'plain_text',
                      property: { content: '任务执行失败，请选择下一步操作：' }
                    }
                  }
                },
                {
                  tag: 'button',
                  property: {
                    text: {
                      tag: 'plain_text',
                      property: { content: '重试' }
                    }
                  }
                },
                {
                  tag: 'button',
                  property: {
                    text: {
                      tag: 'plain_text',
                      property: { content: '再详细点' }
                    }
                  }
                }
              ]
            }
          }
        })
      };
      const result = await parseLarkMessageContent('interactive', JSON.stringify(cardWithButton));
      expect(result.text).toContain('任务执行失败，请选择下一步操作：');
      expect(result.text).not.toContain('重试');
      expect(result.text).not.toContain('再详细点');
    });
  });
});

describe('post code boundaries', () => {
  it.each(['post', 'rich_text'])('keeps indentation, empty lines, nested fences and resources in %s', async type => {
    const source = '   /stop\n\n  ````\n  @_user_1\n';
    const parsed = await parseLarkMessageContent(type, JSON.stringify({ zh_cn: { content_v2: [
      [{ tag: 'text', text: '解释下面的命令' }, { tag: 'img', image_key: 'img_one' }],
      [{ tag: 'code_block', language: 'c++', text: source }],
      [{ tag: 'file', file_key: 'other' }, { tag: 'code_block', language: 'js\n/stop', text: '停' }]
    ] } }), { normalizePostText: text => text.replaceAll('@_user_1', '') });
    expect(parsed.text).toBe('解释下面的命令[图片]\n\n`````c++\n' + source + '\n`````\n\n[文件]\n```\n停\n```');
    expect(parsed.commandPrefix).toBe('解释下面的命令[图片]');
    expect(parsed.resources.map(item => item.key)).toEqual(['img_one', 'other']);
  });
});

describe('文章卡只读根链接', () => {
  it('preserves query parameters across the event, raw card and merge forward', async () => {
    const url = 'https://example.invalid/a?a=1&b=2';
    const card = { title: '示例文章', card_link: { url }, elements: [{ tag: 'button', url: 'https://example.invalid/action' }] };
    const content = JSON.stringify(card);
    const direct = await parseLarkMessageContent('interactive', content);
    expect(direct.text).toContain(url);
    expect(direct.text).not.toContain('/action');
    expect(await parseLarkMessageContent('interactive', JSON.stringify({ json_card: content }))).toEqual(direct);
    const forwarded = await parseLarkMessageContent('merge_forward', '{}', {
      messageId: 'om_parent', fetchMessageItems: async () => [
        { messageId: 'om_child', upperMessageId: 'om_parent', messageType: 'interactive', content }
      ]
    });
    expect(forwarded.text).toBe(direct.text);
  });
  it.each(['javascript:example', 'https://user:private@example.invalid/', 'https://example.invalid/a?access_token=private',
    'https://example.invalid/a#api_key=private', 'https://example.invalid/?X-Amz-Signature=private', 'https://example.invalid/?%74oken=private',
    '/path', 'https:///private', 'https://example.invalid/token/private', 'https://example.invalid/?ticket=private', 'file:///private', 'https://example.invalid/?redirect=https%3A%2F%2Fexample.invalid%2F%3Ftoken%3Dprivate'
  ])('does not pass through %s', async url => {
    const card = await parseLarkMessageContent('interactive', JSON.stringify({ title: '文章', card_link: { url } }));
    expect(card.text).not.toContain(url);
    expect(card.text).toContain('已隐藏');
  });
});
