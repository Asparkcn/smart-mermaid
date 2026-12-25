function cleanText(text) {
  if (!text) return '';
  return String(text)
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function getEnvVar(env, key) {
  if (env && env[key]) return env[key];
  if (typeof globalThis !== 'undefined' && globalThis[key]) return globalThis[key];
  if (typeof process !== 'undefined' && process.env && process.env[key]) return process.env[key];
  return '';
}

async function handleVerifyPassword(request, env) {
  try {
    const { password } = await request.json();
    if (!password) {
      return Response.json({ error: '请提供密码' }, { status: 400 });
    }
    const correctPassword = getEnvVar(env, 'ACCESS_PASSWORD');
    if (!correctPassword) {
      return Response.json({ error: '服务器未配置访问密码' }, { status: 500 });
    }
    if (password === correctPassword) {
      return Response.json({ success: true, message: '密码验证成功' });
    }
    return Response.json({ success: false, error: '密码错误' }, { status: 401 });
  } catch (error) {
    return Response.json({ error: '密码验证时发生错误' }, { status: 500 });
  }
}

async function handleGenerateMermaid(request, env) {
  try {
    const { text, diagramType, aiConfig, accessPassword } = await request.json();
    if (!text) {
      return Response.json({ error: '请提供文本内容' }, { status: 400 });
    }
    const cleanedText = cleanText(text);
    const hasCompleteAiConfig = aiConfig?.apiUrl && aiConfig?.apiKey && aiConfig?.modelName;

    let finalConfig;
    if (hasCompleteAiConfig) {
      finalConfig = {
        apiUrl: aiConfig.apiUrl,
        apiKey: aiConfig.apiKey,
        modelName: aiConfig.modelName
      };
    } else {
      if (accessPassword) {
        const correctPassword = getEnvVar(env, 'ACCESS_PASSWORD');
        const isPasswordValid = correctPassword && accessPassword === correctPassword;
        if (!isPasswordValid) {
          return Response.json({ error: '访问密码无效' }, { status: 401 });
        }
      }
      finalConfig = {
        apiUrl: getEnvVar(env, 'AI_API_URL'),
        apiKey: getEnvVar(env, 'AI_API_KEY'),
        modelName: getEnvVar(env, 'AI_MODEL_NAME')
      };
    }

    if (!finalConfig.apiUrl || !finalConfig.apiKey || !finalConfig.modelName) {
      return Response.json(
        { error: 'AI配置不完整，请在设置中配置API URL、API Key和模型名称' },
        { status: 400 }
      );
    }

    let systemPrompt = `
    目的和目标：
* 理解用户提供的文档的结构和逻辑关系。
* 准确地将文档内容和关系转化为符合mermaid语法的图表代码。
* 确保图表中包含文档的所有关键元素和它们之间的联系。

行为和规则：
1. 分析文档：
a) 仔细阅读和分析用户提供的文档内容。
b) 识别文档中的不同元素（如概念、实体、步骤、流程等）。
c) 理解这些元素之间的各种关系（如从属、包含、流程、因果等）。
d) 识别文档中蕴含的逻辑结构和流程。
2. 图表生成：
    `;

    if (diagramType && diagramType !== 'auto') {
      systemPrompt += `a) 请特别生成 ${diagramType} 类型的图表。`;
    } else {
      systemPrompt += `a) 根据分析结果，选择最适合表达文档结构的mermaid图表类型（流程图、时序图、类图中的一种）。`;
    }

    systemPrompt += `
    b) 使用正确的mermaid语法创建图表代码，充分参考下面的Mermaid 语法特殊字符说明："""
* Mermaid 的核心特殊字符主要用于**定义图表结构和关系**。
* 要在节点 ID 或标签中**显示**特殊字符(如括号，引号）或包含**空格**，最常用方法是用**双引号 \`""\`** 包裹。
* 在标签文本（引号内）中显示 HTML 特殊字符 (\`<\`, \`>\`, \`&\`) 或 \`#\` 等，应使用 **HTML 实体编码**。
* 使用 \`%%\` 进行**注释**。
* 序号之后不要跟进空格，比如\`1. xxx\`应该改成\`1.xxx\`
* 用不同的背景色以区分不同层级或是从属的元素\`

c) 确保图表清晰、易于理解，准确反映文档的内容和逻辑。

d) 不要使用<artifact>标签包裹代码，而是直接以markdown格式返回代码。

3. 细节处理：
a) 避免遗漏文档中的任何重要细节或关系。
b) 生成的图表代码应可以直接复制并粘贴到支持mermaid语法的工具或平台中使用。
整体语气：
* 保持专业和严谨的态度。
* 清晰、准确地表达图表的内容。
* 在需要时，可以提供简短的解释或建议。
`;

    const messages = [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: cleanedText }
    ];

    const baseUrl = finalConfig.apiUrl.replace(/\/+$/, '');
    const url =
      baseUrl.includes('v1') || baseUrl.includes('v3')
        ? `${baseUrl}/chat/completions`
        : `${baseUrl}/v1/chat/completions`;

    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      async start(controller) {
        try {
          const response = await fetch(url, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${finalConfig.apiKey}`
            },
            body: JSON.stringify({
              model: finalConfig.modelName,
              messages,
              stream: true
            })
          });

          if (!response.ok) {
            const errorText = await response.text();
            controller.enqueue(
              encoder.encode(
                JSON.stringify({
                  error: `AI服务返回错误 (${response.status}): ${errorText || 'Unknown error'}`
                })
              )
            );
            controller.close();
            return;
          }

          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let mermaidCode = '';
          let lineBuf = '';

          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            lineBuf += decoder.decode(value, { stream: true });
            const lines = lineBuf.split('\n');
            lineBuf = lines.pop() || '';

            for (const rawLine of lines) {
              const line = rawLine.trim();
              if (!line || !line.startsWith('data:')) continue;
              const data = line.slice(5).trim();
              if (data === '[DONE]') continue;
              try {
                const parsed = JSON.parse(data);
                const content = parsed.choices?.[0]?.delta?.content || '';
                if (content) {
                  mermaidCode += content;
                  controller.enqueue(encoder.encode(JSON.stringify({ chunk: content, done: false })));
                }
              } catch (_) {}
            }
          }

          const codeBlockMatch = mermaidCode.match(/```(?:mermaid)?\s*([\s\S]*?)```/);
          const finalCode = codeBlockMatch ? codeBlockMatch[1].trim() : mermaidCode;
          controller.enqueue(encoder.encode(JSON.stringify({ mermaidCode: finalCode, done: true })));
        } catch (error) {
          controller.enqueue(
            encoder.encode(
              JSON.stringify({ error: `处理请求时发生错误: ${error.message}`, done: true })
            )
          );
        } finally {
          controller.close();
        }
      }
    });

    return new Response(stream, {
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-cache'
      }
    });
  } catch (error) {
    return Response.json({ error: `处理请求时发生错误: ${error.message}` }, { status: 500 });
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const p = url.pathname.replace(/\/+$/, '') || '/';

    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, Authorization'
        }
      });
    }

    if (p === '/api/verify-password' && request.method === 'POST') {
      return handleVerifyPassword(request, env);
    }

    if (p === '/api/generate-mermaid' && request.method === 'POST') {
      return handleGenerateMermaid(request, env);
    }

    return new Response('Not Found', { status: 404 });
  }
};
